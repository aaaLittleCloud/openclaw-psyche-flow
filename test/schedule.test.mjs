import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeScheduleItems, validateEntry, applySchedule, timeInZone,
  currentActivity, upcoming, formatItem, formatScheduleText,
} from '../src/schedule.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-01 is Tuesday; Asia/Shanghai = UTC+8 (no DST).
const TUE_1803 = Date.UTC(2026, 11, 1, 10, 3, 28);
const at = (d, hh, mm = 0) => Date.UTC(2026, 11, d, hh - 8, mm);
const RATE = 0; // sleepinessRate is mandatory on every entry

const sleepItem = () => ({ id: 's1', title: 'Sleep', weekday: 2, start: '23:30', end: '07:30', sleepinessRate: -0.5, note: '' });
const dinnerItem = () => ({ id: 'd1', title: 'Dinner', weekday: 2, start: '18:30', end: '19:00', sleepinessRate: RATE, note: '' });
const base = (extra) => ({ title: 'x', weekday: 2, start: '09:00', end: '10:00', sleepinessRate: RATE, ...extra });

test('validateEntry: sleepinessRate required on add, optional on partial update, clamped to -1..1', () => {
  const missing = validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '10:00' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Missing sleepinessRate/);
  assert.equal(validateEntry(base()).ok, true);
  assert.equal(validateEntry(base({ sleepinessRate: -1 })).ok, true);
  assert.equal(validateEntry(base({ sleepinessRate: 1 })).ok, true);
  assert.equal(validateEntry(base({ sleepinessRate: -1.5 })).ok, false);
  assert.equal(validateEntry(base({ sleepinessRate: 2 })).ok, false);
  const p = validateEntry({ id: 'abc' }, true);
  assert.equal(p.ok, true, 'partial update need not repeat sleepinessRate');
  assert.deepEqual(p.entry, { id: 'abc' });
});

test('validateEntry: weekday/date both empty or both set are invalid', () => {
  assert.equal(validateEntry({ title: 'x', start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, false);
  const both = validateEntry(base({ date: '2026-12-01' }));
  assert.equal(both.ok, false);
  assert.match(both.error, /mutually exclusive/);
});

test('validateEntry: weekday/date/start/end format errors all rejected', () => {
  assert.equal(validateEntry({ title: 'x', weekday: 0, start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 8, start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 1.5, start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, false);
  assert.equal(validateEntry({ title: 'x', date: '2026-02-30', start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, false);
  assert.equal(validateEntry({ title: 'x', date: 'abc', start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, false);
  assert.equal(validateEntry(base({ start: '25:00' })).ok, false);
  assert.equal(validateEntry(base({ end: '9:00' })).ok, false);
});

test('validateEntry: cross-midnight (start>end) valid for any entry, start=end always invalid', () => {
  assert.equal(validateEntry(base({ start: '22:00', end: '21:00' })).ok, true);
  const cross = validateEntry(base({ title: 'Sleep', start: '23:30', end: '07:30' }));
  assert.equal(cross.ok, true);
  assert.equal(cross.entry.start, '23:30');
  assert.equal(cross.entry.end, '07:30');
  assert.equal(validateEntry(base({ start: '09:00', end: '09:00' })).ok, false);
});

test('validateEntry: title/note/partial semantics (no schedule type)', () => {
  assert.equal(validateEntry(base({ title: 'y'.repeat(101) })).ok, false);
  assert.equal(validateEntry(base({ title: 'x', note: 'n'.repeat(201) })).ok, false);
  const v = validateEntry(base({ title: '  Dinner ', start: '18:30', end: '19:00' }));
  assert.equal(v.ok, true);
  assert.equal(v.entry.note, '');
  assert.equal(v.entry.title, 'Dinner');
  assert.equal('type' in v.entry, false, 'no type field on a validated entry');
  assert.equal(validateEntry({ title: 'x' }, true).ok, false);
  assert.equal(validateEntry(null).ok, false);
  assert.equal(validateEntry(5).ok, false);
  assert.equal(validateEntry([1]).ok, false);
});

test('validateEntry: unknown `type` key is ignored and stripped', () => {
  const withType = validateEntry(base({ title: 'Dinner', start: '18:30', end: '19:00', type: 'work' }));
  assert.equal(withType.ok, true);
  assert.equal('type' in withType.entry, false);
  assert.equal(validateEntry(base({ title: 'Dinner', start: '18:30', end: '19:00' })).ok, true, 'no type required');
});

test('sanitizeScheduleItems: drops invalid, keeps valid, ≤200 truncation', () => {
  const mixed = [sleepItem(), { title: 'bad' }, null, 5, { ...dinnerItem(), id: 'd2' }];
  const out = sanitizeScheduleItems(mixed);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 's1');
  assert.equal(out[1].id, 'd2');
  const many = Array.from({ length: 250 }, (_, i) => base({ title: `t${i}` }));
  assert.equal(sanitizeScheduleItems(many).length, 200);
});

test('applySchedule: add generates uuid / update merges / remove deletes', () => {
  const r1 = applySchedule([], 'add', [{ title: 'Dinner', weekday: 2, start: '18:30', end: '19:00', sleepinessRate: RATE, type: 'normal' }]);
  assert.equal(r1.changed, 1);
  assert.deepEqual(r1.errors, []);
  assert.match(r1.items[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal('type' in r1.items[0], false);
  const id = r1.items[0].id;

  const r2 = applySchedule(r1.items, 'update', [{ id, title: 'Supper', start: '21:00', end: '21:30' }]);
  assert.equal(r2.changed, 1);
  assert.equal(r2.items[0].title, 'Supper');
  assert.equal(r2.items[0].start, '21:00');
  assert.equal(r2.items[0].end, '21:30');

  const r3 = applySchedule(r2.items, 'update', [{ id, end: '25:00' }]);
  assert.equal(r3.changed, 0);
  assert.equal(r3.errors.length, 1);

  const r4 = applySchedule(r2.items, 'remove', [{ id }]);
  assert.equal(r4.changed, 1);
  assert.deepEqual(r4.items, []);
});

test('applySchedule: processes one by one without abort, errors go to errors, unknown action errors', () => {
  const r = applySchedule([], 'add', [
    { title: 'a', weekday: 2, start: '09:00', end: '10:00', sleepinessRate: RATE, type: 'normal' },
    { title: '' },
    { title: 'b', weekday: 3, start: '09:00', end: '10:00', sleepinessRate: RATE, type: 'normal' },
  ]);
  assert.equal(r.changed, 2);
  assert.equal(r.errors.length, 1);
  assert.equal(r.items.length, 2);

  assert.deepEqual(applySchedule([], 'remove', [{ id: 'nope' }]).errors, ['No entry found with id "nope"']);
  assert.deepEqual(applySchedule([], 'update', [{ id: 'nope' }]).errors, ['No entry found with id "nope"']);
  const bad = applySchedule([], 'explode', []);
  assert.equal(bad.changed, 0);
  assert.deepEqual(bad.errors, ['Unknown action: explode']);
});

test('timeInZone: timezone conversion, weekday/dateISO/hhmm/weekday name', () => {
  const t = timeInZone(TUE_1803, TZ);
  assert.deepEqual(t, { weekday: 2, hours: 18, minutes: 3, hhmm: '18:03', dateISO: '2026-12-01', weekdayName: 'Tuesday' });
  const t2 = timeInZone(TUE_1803, 'Bad/Zone');
  assert.equal(typeof t2.dateISO, 'string');
  assert.match(t2.hhmm, /^\d{2}:\d{2}$/);
});

test('timeInZone: cached formatters stay correct across interleaved timezones and invalid zones', () => {
  const sh = timeInZone(TUE_1803, 'Asia/Shanghai');
  const ny = timeInZone(TUE_1803, 'America/New_York');
  assert.deepEqual(sh, { weekday: 2, hours: 18, minutes: 3, hhmm: '18:03', dateISO: '2026-12-01', weekdayName: 'Tuesday' });
  assert.equal(ny.dateISO, '2026-12-01');
  assert.notEqual(ny.hhmm, sh.hhmm);

  assert.deepEqual(timeInZone(TUE_1803, 'Asia/Shanghai'), sh);

  const bad1 = timeInZone(TUE_1803, 'Bad/Zone');
  const bad2 = timeInZone(TUE_1803, 'Bad/Zone');
  assert.deepEqual(bad1, bad2);
  assert.match(bad1.hhmm, /^\d{2}:\d{2}$/);
  assert.match(bad1.dateISO, /^\d{4}-\d{2}-\d{2}$/);

  for (const z of ['', '   ', 123, null, undefined]) {
    const r = timeInZone(TUE_1803, z);
    assert.match(r.hhmm, /^\d{2}:\d{2}$/);
  }
});

test('currentActivity: start inclusive end exclusive, cross-midnight sleep counts before its end the next day', () => {
  assert.equal(currentActivity([sleepItem()], at(1, 23, 29), TZ).kind, 'free');
  assert.equal(currentActivity([sleepItem()], at(1, 23, 30), TZ).kind, 'item');
  assert.equal(currentActivity([sleepItem()], at(2, 0, 30), TZ).kind, 'item');
  assert.equal(currentActivity([sleepItem()], at(2, 7, 29), TZ).kind, 'item');
  assert.equal(currentActivity([sleepItem()], at(2, 7, 30), TZ).kind, 'free');
  assert.equal(currentActivity([dinnerItem()], at(1, 18, 29), TZ).kind, 'free');
  assert.equal(currentActivity([dinnerItem()], at(1, 18, 30), TZ).kind, 'item');
  assert.equal(currentActivity([dinnerItem()], at(1, 19, 0), TZ).kind, 'free');
});

test('currentActivity: date entry only on its day; same time multiple takes earliest start', () => {
  const dateItem = { id: 'd', title: 'Date', date: '2026-12-02', start: '10:00', end: '11:00', sleepinessRate: RATE, note: '' };
  assert.equal(currentActivity([dateItem], at(2, 10, 30), TZ).kind, 'item');
  assert.equal(currentActivity([dateItem], at(3, 10, 30), TZ).kind, 'free');
  const early = { id: 'e', title: 'Morning meeting', weekday: 2, start: '09:30', end: '10:30', sleepinessRate: RATE, note: '' };
  const late = { id: 'l', title: 'Later', weekday: 2, start: '10:00', end: '11:00', sleepinessRate: RATE, note: '' };
  const ca = currentActivity([late, early], at(1, 10, 15), TZ);
  assert.equal(ca.kind, 'item');
  assert.equal(ca.item.id, 'e');
});

test("upcoming: today's remainder + future sorted by time, correct labels, count limit", () => {
  const items = [
    { id: 'mtg', title: 'Morning meeting', weekday: 3, start: '09:00', end: '10:00', sleepinessRate: RATE, note: '' },
    dinnerItem(),
    sleepItem(),
    { id: 'gym', title: 'Workout', weekday: 5, start: '20:00', end: '21:00', sleepinessRate: RATE, note: '' },
    { id: 'trip', title: 'Trip', date: '2026-12-15', start: '08:00', end: '12:00', sleepinessRate: RATE, note: '' },
    { id: 'old', title: 'Finished', weekday: 2, start: '08:00', end: '09:00', sleepinessRate: RATE, note: '' },
  ];
  const up = upcoming(items, TUE_1803, TZ, 5);
  assert.deepEqual(up.map((u) => [u.label, u.item.id]), [
    ['Today', 'd1'], ['Today', 's1'], ['Tomorrow', 'mtg'], ['Friday', 'gym'], ['Tuesday', 'old'],
  ]);
  assert.equal(upcoming(items, TUE_1803, TZ, 2).length, 2);
  const upAll = upcoming(items, TUE_1803, TZ, 10);
  assert.deepEqual(upAll.map((u) => [u.label, u.item.id]), [
    ['Today', 'd1'], ['Today', 's1'], ['Tomorrow', 'mtg'], ['Friday', 'gym'], ['Tuesday', 'old'], ['2026-12-15', 'trip'],
  ]);
});

test('upcoming: cross-midnight sleep listed as "Today" in the early morning of the next day', () => {
  const up = upcoming([sleepItem()], at(2, 0, 30), TZ, 5);
  assert.deepEqual(up.map((u) => [u.label, u.item.id]), [['Today', 's1'], ['Tuesday', 's1']]);
});

test('formatItem: title/time/note only; type is data, no display label', () => {
  assert.equal(formatItem({ title: 'Sleep', start: '23:30', end: '07:30', type: 'sleep', note: '' }), '"Sleep" 23:30-07:30');
  assert.equal(formatItem({ title: 'Dinner', start: '18:30', end: '19:00', type: 'normal', note: '' }), '"Dinner" 18:30-19:00');
  assert.equal(formatItem({ title: 'Dinner', start: '18:30', end: '19:00', type: 'normal', note: 'with mom' }), '"Dinner" 18:30-19:00: with mom');
  assert.equal(formatItem({ title: 'Nap', start: '13:00', end: '14:00', type: 'rest', note: '' }), '"Nap" 13:00-14:00');
});

test('formatScheduleText: today grouping + in-progress highlight', () => {
  const out = formatScheduleText([dinnerItem(), sleepItem()], 'today', TUE_1803, TZ);
  assert.equal(out, '[Today]\n- "Dinner" 18:30-19:00\n- "Sleep" 23:30-07:30');
  const out2 = formatScheduleText([sleepItem()], 'today', at(2, 0, 30), TZ);
  assert.equal(out2, '[Today]\n- In progress: "Sleep" 23:30-07:30');
});

test('formatScheduleText: week groups by day, empty returns "No schedule entries.", all groups', () => {
  const items = [
    dinnerItem(), sleepItem(),
    { id: 'mtg', title: 'Morning meeting', weekday: 3, start: '09:00', end: '10:00', sleepinessRate: RATE, note: '' },
    { id: 'gym', title: 'Workout', weekday: 5, start: '20:00', end: '21:00', sleepinessRate: RATE, note: '' },
    { id: 'trip', title: 'Trip', date: '2026-12-15', start: '08:00', end: '12:00', sleepinessRate: RATE, note: '' },
  ];
  const week = formatScheduleText(items, 'week', TUE_1803, TZ);
  assert.match(week, /\[Today\]/);
  assert.match(week, /\[Tomorrow\]\n- "Morning meeting" 09:00-10:00/);
  assert.match(week, /\[Friday\]\n- "Workout" 20:00-21:00/);
  assert.equal(week.includes('Trip'), false);
  assert.equal(formatScheduleText([], 'week', TUE_1803, TZ), 'No schedule entries.');
  const all = formatScheduleText(items, 'all', TUE_1803, TZ);
  assert.match(all, /\[2026-12-15\]\n- "Trip" 08:00-12:00/);
  assert.match(all, /\[Tuesday \(weekly\)\]/);
  assert.match(all, /\[Friday \(weekly\)\]/);
  const tomorrow = formatScheduleText(items, 'tomorrow', TUE_1803, TZ);
  assert.equal(tomorrow, '[Tomorrow]\n- "Morning meeting" 09:00-10:00');
});

const localNoon = new Date(2026, 11, 15, 12, 0, 0).getTime();
const localDateStr = (plusDays) => {
  const dt = new Date(2026, 11, 15 + plusDays, 12, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
};

test('validateEntry: date range — yesterday rejected, today and today+365 pass, today+366 rejected', () => {
  const entry = (date) => ({ title: 'x', date, start: '09:00', end: '10:00', sleepinessRate: RATE });
  const yesterday = validateEntry(entry(localDateStr(-1)), false, { now: localNoon });
  assert.equal(yesterday.ok, false);
  assert.match(yesterday.error, /Date must be within today to one year ahead/);
  assert.equal(validateEntry(entry(localDateStr(0)), false, { now: localNoon }).ok, true);
  assert.equal(validateEntry(entry(localDateStr(365)), false, { now: localNoon }).ok, true);
  const beyond = validateEntry(entry(localDateStr(366)), false, { now: localNoon });
  assert.equal(beyond.ok, false);
  assert.match(beyond.error, /Date must be within today to one year ahead/);
});

test('validateEntry: opts.now omitted, weekday not range-limited', () => {
  assert.equal(validateEntry({ title: 'x', date: '1999-01-01', start: '09:00', end: '10:00', sleepinessRate: RATE }).ok, true);
  assert.equal(validateEntry(base({ weekday: 3 }), false, { now: localNoon }).ok, true);
  assert.equal(validateEntry({ id: 'a', date: '1999-01-01' }, true, { now: localNoon }).ok, false);
  assert.equal(validateEntry({ id: 'a', title: 'y' }, true, { now: localNoon }).ok, true);
  assert.equal(validateEntry({ title: 'x', date: localDateStr(0), start: '09:00', end: '10:00', sleepinessRate: RATE }, false, null).ok, true);
  assert.equal(validateEntry({ title: 'x', date: localDateStr(0), start: '09:00', end: '10:00', sleepinessRate: RATE }, false, { now: NaN }).ok, true);
});

test('sanitizeScheduleItems ignores and strips unknown `type` keys', () => {
  const out = sanitizeScheduleItems([
    { id: 'a', title: 'A', weekday: 2, start: '09:00', end: '10:00', sleepinessRate: RATE, type: 'work', note: '' },
    { id: 'b', title: 'B', weekday: 3, start: '22:00', end: '06:00', sleepinessRate: RATE, type: 'sleeping', note: '' },
  ]);
  assert.equal(out.length, 2);
  assert.equal('type' in out[0], false);
  assert.equal('type' in out[1], false);
  assert.equal(out[1].start, '22:00');
  assert.equal(out[1].end, '06:00');
});

test('formatItem: no type label for any schedule type', () => {
  for (const type of ['normal', 'sleep', 'rest', 'work', 'sport', 'social', 'leisure']) {
    assert.equal(formatItem({ title: 'X', start: '09:00', end: '10:00', type, note: '' }), '"X" 09:00-10:00');
  }
});

test('formatScheduleText: entries carry no type label', () => {
  const out = formatScheduleText(
    [{ id: 'w1', title: 'Meeting', weekday: 2, start: '18:30', end: '19:00', sleepinessRate: RATE, type: 'work', note: '' }],
    'today', TUE_1803, TZ,
  );
  assert.equal(out, '[Today]\n- "Meeting" 18:30-19:00');
});

test('validateEntry: legacy emotionTargets/tauHours are ignored, never persisted', () => {
  const entry = {
    title: 'Mood', weekday: 2, start: '09:00', end: '10:00', sleepinessRate: RATE,
    emotionTargets: { joy: 0.5, anger: 0.5 }, tauHours: 2,
  };
  const ok = validateEntry(entry);
  assert.equal(ok.ok, true, 'legacy fields must not invalidate an otherwise valid entry');
  assert.equal('emotionTargets' in ok.entry, false, 'emotionTargets is dropped');
  assert.equal('tauHours' in ok.entry, false, 'tauHours is dropped');
});

test('validateEntry: voiceGain/stickerGain optional in 0..2, rounded to 2 decimals', () => {
  const entry = (extra) => ({ title: 'Mood', weekday: 2, start: '09:00', end: '10:00', sleepinessRate: RATE, ...extra });
  const plain = validateEntry(entry({}));
  assert.equal(plain.ok, true);
  assert.equal('voiceGain' in plain.entry, false, 'gains are absent unless set');
  assert.equal('stickerGain' in plain.entry, false);

  const set = validateEntry(entry({ voiceGain: 1.5, stickerGain: 0.2 }));
  assert.equal(set.ok, true);
  assert.equal(set.entry.voiceGain, 1.5);
  assert.equal(set.entry.stickerGain, 0.2);

  const rounded = validateEntry(entry({ voiceGain: 1.234 }));
  assert.equal(rounded.entry.voiceGain, 1.23);

  for (const key of ['voiceGain', 'stickerGain']) {
    const low = validateEntry(entry({ [key]: -0.1 }));
    assert.equal(low.ok, false);
    assert.match(low.error, new RegExp(`${key} must be in 0..2`));
    const high = validateEntry(entry({ [key]: 2.1 }));
    assert.equal(high.ok, false);
    assert.match(high.error, new RegExp(`${key} must be in 0..2`));
    const nan = validateEntry(entry({ [key]: 'x' }));
    assert.equal(nan.ok, false);
  }
});

test('applySchedule: returns ids of added/updated/removed entries', () => {
  const added = applySchedule([], 'add', [
    { title: 'A', weekday: 2, start: '09:00', end: '10:00', sleepinessRate: RATE },
    { title: 'B', weekday: 3, start: '09:00', end: '10:00', sleepinessRate: RATE },
  ]);
  assert.equal(added.ids.length, 2);
  for (const id of added.ids) {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  }
  assert.deepEqual(added.ids, added.items.map((i) => i.id));

  const firstId = added.ids[0];
  const updated = applySchedule(added.items, 'update', [{ id: firstId, title: 'A2' }]);
  assert.deepEqual(updated.ids, [firstId]);
  const removed = applySchedule(added.items, 'remove', [{ id: firstId }]);
  assert.deepEqual(removed.ids, [firstId]);
  const missing = applySchedule([], 'remove', [{ id: 'nope' }]);
  assert.deepEqual(missing.ids, []);
});

test('formatItem/formatScheduleText: showId appends id only when asked', () => {
  const item = { id: 'abc-123', title: 'Dinner', weekday: 2, start: '18:30', end: '19:00', sleepinessRate: 0, note: '' };
  assert.equal(formatItem(item), '"Dinner" 18:30-19:00');
  assert.equal(formatItem(item, true), '"Dinner" 18:30-19:00 (id abc-123)');
  const out = formatScheduleText([item], 'all', TUE_1803, TZ, true);
  assert.match(out, /\(id abc-123\)/);
  const noId = formatScheduleText([item], 'all', TUE_1803, TZ);
  assert.doesNotMatch(noId, /id abc-123/);
});
