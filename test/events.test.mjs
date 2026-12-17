import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCron, cronMatches, sanitizeEvents, validateEventGroups,
  rollDailyEvents, expireEvents, activeEvents, ensureEventIds,
  DEFAULT_EVENT_VALUES,
} from '../src/events.ts';
import { defaultAgentState } from '../src/state.ts';
import { DEFAULT_EMOTIONS } from '../src/emotions.ts';
import { applyMoodDeltas } from '../src/mood-math.ts';
import { resolveConfig } from '../src/config.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-01 is Tuesday; CST = UTC+8
const NINE_AM = Date.UTC(2026, 11, 1, 1, 0, 0); // 2026-12-01 09:00 CST
const NOON = Date.UTC(2026, 11, 1, 4, 0, 0); // 2026-12-01 12:00 CST
const DAY = 86400e3;

const ALL_MIN = Array.from({ length: 60 }, (_, i) => i);
const STEP5_MIN = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const ALL_HOURS = Array.from({ length: 24 }, (_, i) => i);
const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
const ALL_DATES = Array.from({ length: 31 }, (_, i) => i + 1);
const ALL_MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

const baseState = () => defaultAgentState('ev-test');

test('ensureEventIds: generates a stable id from name+cron, keeps explicit ids (P2-3)', () => {
  const raw = [
    { name: 'Slept well', text: 't', cron: '0 7 * * *' },
    { id: 'custom', name: 'X', text: 't', cron: '0 8 * * *' },
  ];
  const out = ensureEventIds(raw);
  assert.ok(out[0].id && out[0].id.startsWith('ev-'), 'should auto-generate a deterministic id');
  assert.equal(out[0].id, ensureEventIds(raw)[0].id, 'id should be stable across calls (no churn on reload)');
  assert.equal(out[1].id, 'custom', 'explicit id should be kept');
});

test('resolveConfig: hand-written randomEvents without id survive with an auto-generated id (P2-3)', () => {
  const cfg = resolveConfig({ randomEvents: [{ name: 'Morning', text: 't', cron: '0 7 * * *' }] });
  assert.equal(cfg.randomEvents.length, 1, 'event without id should survive sanitize (auto-generated id)');
  assert.ok(cfg.randomEvents[0].id, 'event should have an auto-generated id');
});

test('sanitizeEvents: reserved ids (__proto__/constructor/prototype) are dropped', () => {
  const out = sanitizeEvents([
    { id: '__proto__', name: 'a', text: 'a', cron: '0 9 * * *' },
    { id: 'constructor', name: 'b', text: 'b', cron: '0 9 * * *' },
    { id: 'ok-id', name: 'c', text: 'c', cron: '0 9 * * *' },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'ok-id');
});

test('ensureEventIds: same name+cron but different text get distinct ids (survive id-dedup)', () => {
  const out = ensureEventIds([
    { name: 'Mood', text: 'one', cron: '0 9 * * *' },
    { name: 'Mood', text: 'two', cron: '0 9 * * *' },
  ]);
  assert.notEqual(out[0].id, out[1].id);
  assert.equal(sanitizeEvents(out).length, 2, 'both events survive the id-dedup');
});

test('parseCron: *, single value, list, range, step, dedupe and sort', () => {
  assert.deepEqual(parseCron('* * * * *'), [ALL_MIN, ALL_HOURS, ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9 * * *'), [[0], [9], ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 20 1,3,5 * *'), [[0], [20], [1, 3, 5], ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9-17 * * *'), [[0], Array.from({ length: 9 }, (_, i) => i + 9), ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('*/5 * * * *'), [STEP5_MIN, ALL_HOURS, ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9-17/4 * * *'), [[0], [9, 13, 17], ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('5,1,5 9 * * *'), [[1, 5], [9], ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9 * * 1-5'), [[0], [9], ALL_WEEKDAYS, ALL_DATES, [1, 2, 3, 4, 5]]);
});

test('parseCron: invalid syntax → null', () => {
  for (const bad of [
    'x 9 * * *', '60 9 * * *', '0 24 * * *', '0 9 * 32 *', '0 9 * * 0',
    '0 9 * * * extra', '0 9 * *', '', '   ', 42, null, undefined,
    '0 9 * * 1-5/0', '*/0 * * * *', '0 9 * * 13-', '0 9 * * ,5', '0-9- * * * *',
  ]) {
    assert.equal(parseCron(bad), null, `should reject: ${JSON.stringify(bad)}`);
  }
});

test('parseCron: weekday and (date/month) mutually exclusive — only one side can be set', () => {
  assert.notEqual(parseCron('0 9 1-5 * *'), null);
  assert.notEqual(parseCron('0 9 * 15 12'), null);
  assert.notEqual(parseCron('0 9 * 1,15 6-8'), null);
  assert.equal(parseCron('0 9 1-5 15 *'), null);
  assert.equal(parseCron('0 9 1-5 * 12'), null);
  assert.equal(parseCron('0 9 1-5 15 12'), null);
});

test('sanitizeEvents: mutually-exclusive invalid cron falls back to * * * * *', () => {
  const out = sanitizeEvents([{ id: 'a', cron: '0 9 1-5 15 12' }]);
  assert.equal(out[0].cron, '* * * * *');
});

test('cronMatches: field AND semantics, weekday 1=Monday, minute boundary, invalid → false', () => {
  assert.equal(cronMatches('0 9 * * *', NINE_AM, TZ), true);
  assert.equal(cronMatches('0 9 * * *', NINE_AM + 59e3, TZ), true);
  assert.equal(cronMatches('0 9 * * *', NINE_AM + 60e3, TZ), false);
  assert.equal(cronMatches('30 9 1-5 * *', Date.UTC(2026, 11, 1, 1, 30, 0), TZ), true);
  assert.equal(cronMatches('30 9 1-5 * *', Date.UTC(2026, 11, 5, 1, 30, 0), TZ), false);
  assert.equal(cronMatches('0 12 1 * *', Date.UTC(2026, 11, 7, 4, 0, 0), TZ), true);
  assert.equal(cronMatches('0 12 1 * *', Date.UTC(2026, 11, 6, 4, 0, 0), TZ), false);
  assert.equal(cronMatches('0 9 * 15 12', Date.UTC(2026, 11, 15, 1, 0, 0), TZ), true);
  assert.equal(cronMatches('0 9 * 15 12', Date.UTC(2026, 11, 14, 1, 0, 0), TZ), false);
  assert.equal(cronMatches('*/30 * * * *', NINE_AM, TZ), true);
  assert.equal(cronMatches('*/30 * * * *', NINE_AM + 15 * 60e3, TZ), false);
  assert.equal(cronMatches('banana', NINE_AM, TZ), false);
});

test('sanitizeEvents: cron/probability defaults, invalid falls back', () => {
  const out = sanitizeEvents([
    { id: 'a' },
    { id: 'b', probability: 0.3 },
    { id: 'c', cron: undefined },
    { id: 'd', cron: 'banana' },
    { id: 'e', cron: 42 },
    { id: 'f', cron: '0 7 * * *', probability: 0.6 },
    { id: 'g', probability: 5 },
    { id: 'h', cron: '0 7 * * *' },
  ]);
  const byId = Object.fromEntries(out.map((e) => [e.id, e]));
  assert.equal(byId.a.cron, '0 9 * * *');
  assert.equal(byId.a.probability, 0.5);
  assert.equal(byId.b.probability, 0.3);
  assert.equal(byId.c.cron, '0 9 * * *');
  assert.equal(byId.c.probability, 0.5);
  assert.equal(byId.d.cron, '* * * * *');
  assert.equal(byId.d.probability, 0.5);
  assert.equal(byId.e.cron, '* * * * *');
  assert.equal(byId.f.cron, '0 7 * * *');
  assert.equal(byId.f.probability, 0.6);
  assert.equal(byId.g.probability, 1);
  assert.equal(byId.h.cron, '0 7 * * *');
  assert.equal(byId.h.probability, 0.5);
  const explicit = sanitizeEvents([{ id: 'i', cron: '0 7 * * *', probability: 0.6 }]);
  assert.equal(explicit[0].probability, 0.6);
});

test('sanitizeEvents/validateEventGroups: null probability uses default 0.5, not Number(null)=0', () => {
  const out = sanitizeEvents([
    { id: 'a', probability: null },
    { id: 'b', probability: undefined },
  ]);
  assert.equal(out[0].probability, 0.5);
  assert.equal(out[1].probability, 0.5);
  // two nulls → 0.5 each, group sum = 1.0, valid.
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: null },
    { id: 'b', exclusiveGroup: 'g', probability: null },
  ]), null);
  // null(0.5) + 0.8 = 1.3 > 1 → rejected.
  const bad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: null },
    { id: 'b', exclusiveGroup: 'g', probability: 0.8 },
  ]);
  assert.equal(bad.ok, false);
});

test('sanitizeEvents: exclusive group probability sum >1 → scaled proportionally to 1 (deterministic)', () => {
  const raw = [
    { id: 'a', exclusiveGroup: 'g', probability: 0.8 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.5 },
    { id: 'c', exclusiveGroup: '', probability: 1 },
  ];
  const out = sanitizeEvents(raw);
  const a = out.find((e) => e.id === 'a');
  const b = out.find((e) => e.id === 'b');
  assert.ok(Math.abs(a.probability - 0.8 / 1.3) < 1e-9);
  assert.ok(Math.abs(b.probability - 0.5 / 1.3) < 1e-9);
  assert.ok(Math.abs(a.probability + b.probability - 1) < 1e-9);
  assert.equal(out.find((e) => e.id === 'c').probability, 1);
  const out2 = sanitizeEvents(raw);
  assert.deepEqual(out2, out);
  const ok = sanitizeEvents([
    { id: 'x', exclusiveGroup: 'h', probability: 0.6 },
    { id: 'y', exclusiveGroup: 'h', probability: 0.4 },
  ]);
  assert.equal(ok.find((e) => e.id === 'x').probability, 0.6);
  assert.equal(ok.find((e) => e.id === 'y').probability, 0.4);
});

test('validateEventGroups: valid → null, over 1 → error, multiple/empty groups/tolerance/default 0.5', () => {
  assert.equal(validateEventGroups(null), null);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.4 },
  ]), null);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: '', probability: 1 },
    { id: 'b', exclusiveGroup: '', probability: 1 },
  ]), null);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.4000000005 },
  ]), null);
  const bad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.8 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.5 },
  ]);
  assert.deepEqual(bad, { ok: false, error: 'Exclusive group "g" probability sum 1.3 exceeds 1' });
  const multi = validateEventGroups([
    { id: 'x1', exclusiveGroup: 'x', probability: 0.5 },
    { id: 'x2', exclusiveGroup: 'x', probability: 0.5 },
    { id: 'y1', exclusiveGroup: 'y', probability: 0.9 },
    { id: 'y2', exclusiveGroup: 'y', probability: 0.9 },
  ]);
  assert.deepEqual(multi, { ok: false, error: 'Exclusive group "y" probability sum 1.8 exceeds 1' });
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.9 },
    { id: 'b', exclusiveGroup: 'g' },
  ]).ok, false);
  assert.equal(validateEventGroups([
    { exclusiveGroup: 'g', probability: 0.8 },
    { exclusiveGroup: 'g', probability: 0.8 },
  ]), null);
});

test('sanitizeEvents: DEFAULT_EVENT_VALUES defaults (cooldownDays 1, durationMinutes 1440) + name/text truncation', () => {
  assert.deepEqual(DEFAULT_EVENT_VALUES, { cooldownDays: 1, durationMinutes: 1440 });
  const out = sanitizeEvents([{ id: 'a', name: 'n'.repeat(60), text: 't'.repeat(250) }]);
  assert.equal(out[0].cooldownDays, 1);
  assert.equal(out[0].durationMinutes, 1440);
  assert.equal(out[0].name, 'n'.repeat(50));
  assert.equal(out[0].text, 't'.repeat(200));
});

test('sanitizeEvents: 50-event cap, cron over 100 chars falls back, one-shot deltas sanitized', () => {
  const many = Array.from({ length: 55 }, (_, i) => ({ id: `e${i}` }));
  const out = sanitizeEvents(many);
  assert.equal(out.length, 50);
  assert.equal(out[0].id, 'e0');
  assert.equal(out[49].id, 'e49');
  const longCron = `0 9 ${Array.from({ length: 60 }, () => '1').join(',')} * *`;
  assert.ok([...longCron].length > 100);
  assert.equal(sanitizeEvents([{ id: 'a', cron: longCron }])[0].cron, '* * * * *');
  const okCron = `0 9 ${Array.from({ length: 44 }, () => '1').join(',')} * *`;
  assert.ok([...okCron].length <= 100);
  assert.equal(sanitizeEvents([{ id: 'b', cron: okCron }])[0].cron, okCron);
  const eff = sanitizeEvents([{ id: 'c', sleepinessDelta: 500, emotionDelta: { joy: 5, sadness: -3, calm: 0.9, bogus: 1 } }]);
  assert.equal(eff[0].sleepinessDelta, 100, 'sleepinessDelta clamped to 100');
  assert.equal(eff[0].emotionDelta.joy, 1, 'joy clamped to 1');
  assert.equal(eff[0].emotionDelta.sadness, -1, 'sadness clamped to −1');
  assert.equal('calm' in eff[0].emotionDelta, false, 'calm is not a delta key');
  assert.equal('bogus' in eff[0].emotionDelta, false, 'unknown keys dropped');
  const def = sanitizeEvents([{ id: 'd' }])[0];
  assert.deepEqual(def.emotionDelta, {}, 'missing delta → empty object');
  assert.equal(def.sleepinessDelta, 0, 'missing delta → 0');
});

test('sanitizeEvents: group members whose cron differs from the group head are dropped (order unchanged)', () => {
  const out = sanitizeEvents([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *' },
    { id: 'b', exclusiveGroup: 'g', cron: '0 10 * * *' },
    { id: 'c', exclusiveGroup: 'g', cron: '0 9 * * *' },
    { id: 'd', exclusiveGroup: '', cron: '0 10 * * *' },
  ]);
  assert.deepEqual(out.map((e) => e.id), ['a', 'c', 'd']);
  const out2 = sanitizeEvents([
    { id: 'x', exclusiveGroup: 'h' },
    { id: 'y', exclusiveGroup: 'h' },
  ]);
  assert.deepEqual(out2.map((e) => e.id), ['x', 'y']);
});

test('validateEventGroups: group cron mismatch → hard reject', () => {
  const cronBad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.5 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 10 * * *', probability: 0.5 },
  ]);
  assert.deepEqual(cronBad, { ok: false, error: 'Exclusive group "g" has inconsistent scheduling (cron must match)' });
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.4 },
  ]), null);
  const probBad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.8 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.8 },
  ]);
  assert.deepEqual(probBad, { ok: false, error: 'Exclusive group "g" probability sum 1.6 exceeds 1' });
});

const eventCfg = {
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'e1', name: 'Event one', text: 'Feeling good today.', cron: '0 9 * * *', probability: 1, cooldownDays: 2,
      durationMinutes: 480,
    },
    { id: 'never', name: 'Never fires', text: 'Zero probability.', cron: '* * * * *', probability: 0, cooldownDays: 0, durationMinutes: 60 },
  ],
};

test('rollDailyEvents: rolls once at the matching minute, no re-roll in the same minute, no fire on cron mismatch', () => {
  const s1 = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  assert.equal(s1.activeEffects.length, 1);
  assert.equal(s1.eventLastMinute.e1, Math.floor(NINE_AM / 60000));
  const s2 = rollDailyEvents(s1, eventCfg, NINE_AM + 30e3, TZ);
  assert.deepEqual(s2, s1);
  const s3 = rollDailyEvents(s1, eventCfg, NINE_AM + 60e3, TZ);
  assert.equal(s3.activeEffects.length, 1);
  assert.equal(s3.eventLastMinute.e1, Math.floor(NINE_AM / 60000));
  const s4 = rollDailyEvents(s3, eventCfg, NINE_AM + DAY, TZ);
  assert.equal(s4.eventLastMinute.e1, Math.floor((NINE_AM + DAY) / 60000));
});

test('rollDailyEvents: an event with no deltas records text+duration+eventLastHit without touching variables', () => {
  const s = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  assert.equal(s.sleepiness, 0, 'no sleepinessDelta → unchanged');
  assert.deepEqual(s.emotions, DEFAULT_EMOTIONS(), 'no emotionDelta → unchanged');
  const eff = s.activeEffects[0];
  assert.equal(eff.eventId, 'e1');
  assert.equal(eff.name, 'Event one');
  assert.equal(eff.endsAt, NINE_AM + 480 * 60e3);
  assert.match(eff.id, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.equal(s.eventLastHit.e1, NINE_AM);
});

test('rollDailyEvents: a hit applies one-shot emotionDelta and sleepinessDelta directly to the state', () => {
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [
      {
        id: 'boost', name: 'A boost', text: 'Feeling refreshed.', cron: '0 9 * * *',
        probability: 1, cooldownDays: 1, durationMinutes: 60,
        emotionDelta: { joy: 0.4, sadness: 0 }, sleepinessDelta: -20,
      },
    ],
  };
  const start = baseState();
  const s = rollDailyEvents(start, cfg, NINE_AM, TZ);
  // Same rule as psyche_feel: damped by tanh(1.4·d) and absorbed from calm, not raw added.
  const expectedJoy = Math.tanh(1.4 * 0.4);
  assert.ok(Math.abs(s.emotions.joy - expectedJoy) < 1e-9, 'joy share = tanh(1.4·0.4) damped delta (same as psyche_feel)');
  assert.ok(Math.abs(Object.values(s.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-9, 'distribution stays normalized');
  assert.equal(s.eventLastHit.boost, NINE_AM);
  // sleepiness clamps at 0 from 0 + (-20): use a starting value to see the delta
  const sleepier = { ...baseState(), sleepiness: 50, sleepinessAt: NINE_AM };
  const s2 = rollDailyEvents(sleepier, cfg, NINE_AM, TZ);
  assert.equal(s2.sleepiness, 30, 'sleepinessDelta −20 applied once');
  assert.equal(s2.sleepinessAt, NINE_AM, 'sleepiness clock anchored at the hit, not regressed');
  // original state not mutated (pure)
  assert.equal(start.emotions.joy, 0);
  assert.equal(sleepier.sleepiness, 50);
});

test('rollDailyEvents: emotionDelta uses the SAME math as psyche_feel (damping, calm buffer, top-3)', () => {
  const deltas = { joy: 0.8, fear: -0.5, anger: 0.3, disgust: 0.2, surprise: -0.1 };
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [{
      id: 'mix', name: 'Mix', text: 'x', cron: '0 9 * * *',
      probability: 1, cooldownDays: 1, durationMinutes: 60,
      emotionDelta: deltas,
    }],
  };
  // A non-neutral starting distribution so the calm-buffer / decrease paths are exercised too.
  const start = { ...baseState(), emotions: { ...DEFAULT_EMOTIONS(), sadness: 0.2, calm: 0.8 } };
  const eventResult = rollDailyEvents(start, cfg, NINE_AM, TZ);
  const feelResult = applyMoodDeltas(start.emotions, deltas, 3);
  assert.deepEqual(eventResult.emotions, feelResult.values, 'event hit must produce exactly the same distribution as psyche_feel');
  assert.equal(feelResult.applied, 3, '5 non-zero deltas → top 3 applied');
  assert.equal(feelResult.ignored, 2, '2 deltas beyond the cap are ignored');
  assert.equal(start.emotions.sadness, 0.2, 'input state not mutated');
});

test('rollDailyEvents: a large single emotionDelta is damped, never applied raw', () => {
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [{
      id: 'big', name: 'Big', text: 'x', cron: '0 9 * * *',
      probability: 1, cooldownDays: 1, durationMinutes: 60,
      emotionDelta: { joy: 1 },
    }],
  };
  const s = rollDailyEvents(baseState(), cfg, NINE_AM, TZ);
  assert.ok(Math.abs(s.emotions.joy - Math.tanh(1.4)) < 1e-9, 'raw +1 damped to tanh(1.4) ≈ 0.885, not a full 1.0 swing');
  assert.ok(s.emotions.calm > 0, 'calm keeps the remainder, never driven negative by a single delta');
});

test('rollDailyEvents: cooldown — skips day 2, hits again day 3', () => {
  const s1 = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  assert.equal(s1.activeEffects.length, 1);
  const s2 = rollDailyEvents(s1, eventCfg, NINE_AM + DAY, TZ);
  assert.equal(s2.activeEffects.length, 1);
  assert.equal(s2.eventLastMinute.e1, Math.floor((NINE_AM + DAY) / 60000));
  const s3 = rollDailyEvents(s2, eventCfg, NINE_AM + 2 * DAY, TZ);
  assert.equal(s3.activeEffects.length, 2);
});

test('rollDailyEvents: switch off rolls nothing, probability 0 consumes the minute but has no effect', () => {
  const off = rollDailyEvents(baseState(), { ...eventCfg, randomEventsEnabled: false }, NINE_AM, TZ);
  assert.deepEqual(off.activeEffects, []);
  assert.deepEqual(off.eventLastMinute, {});
  const onlyNever = {
    randomEventsEnabled: true,
    randomEvents: [{ id: 'n', name: 'N', text: 'x', cron: '* * * * *', probability: 0, cooldownDays: 0, durationMinutes: 60 }],
  };
  const s = rollDailyEvents(baseState(), onlyNever, NOON, TZ);
  assert.equal(s.sleepiness, 0);
  assert.deepEqual(s.emotions, DEFAULT_EMOTIONS());
  assert.equal(s.activeEffects.length, 0);
  assert.equal(s.eventLastMinute.n, Math.floor(NOON / 60000));
});

test('expireEvents / activeEvents: endsAt≤now filtered out', () => {
  const s = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  const before = expireEvents(s, NINE_AM + 480 * 60e3 - 1);
  assert.equal(before.activeEffects.length, 1);
  const after = expireEvents(s, NINE_AM + 480 * 60e3);
  assert.equal(after.activeEffects.length, 0);
  assert.equal(activeEvents(s, NINE_AM + 480 * 60e3).length, 0);
  const act = activeEvents(s, NINE_AM);
  assert.deepEqual(act, [{ eventId: 'e1', name: 'Event one', text: 'Feeling good today.', endsAt: NINE_AM + 480 * 60e3 }]);
});

const groupCfg = (overrides = {}) => ({
  randomEventsEnabled: true,
  randomEvents: [
    { id: 'a', name: 'Event A', text: 'Alpha.', cron: '* * * * *', probability: 0, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: 'g', ...overrides.a },
    { id: 'b', name: 'Event B', text: 'Beta.', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: 'g', ...overrides.b },
  ],
});

test('exclusiveGroup: first hit (probability 1) stops the group', () => {
  const cfg = groupCfg({ a: { probability: 1 }, b: { probability: 0 } });
  const s = rollDailyEvents(baseState(), cfg, NOON, TZ);
  assert.equal(s.activeEffects.length, 1);
  assert.equal(s.activeEffects[0].eventId, 'a');
  assert.equal(s.eventLastHit.b, undefined);
});

test('exclusiveGroup: first in group cooling down/missed → second can fire', () => {
  const st = baseState();
  st.eventLastHit.a = NOON;
  const s = rollDailyEvents(st, groupCfg({ a: { cooldownDays: 2 } }), NOON + DAY, TZ);
  assert.equal(s.activeEffects.length, 1);
  assert.equal(s.activeEffects[0].eventId, 'b');
  const s2 = rollDailyEvents(baseState(), groupCfg(), NOON, TZ);
  assert.equal(s2.activeEffects.length, 1);
  assert.equal(s2.activeEffects[0].eventId, 'b');
});

test('exclusiveGroup: different groups and empty-group events can fire in the same minute', () => {
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [
      { id: 'a', name: 'A', text: 'A', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: 'x' },
      { id: 'b', name: 'B', text: 'B', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: 'y' },
      { id: 'c', name: 'C', text: 'C', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: '' },
      { id: 'd', name: 'D', text: 'D', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: '' },
    ],
  };
  const s = rollDailyEvents(baseState(), cfg, NOON, TZ);
  assert.deepEqual(s.activeEffects.map((e) => e.eventId).sort(), ['a', 'b', 'c', 'd']);
});

test('resolveConfig: default randomEvents self-consistent (no exclusive-group cron conflict, all three kept)', () => {
  const cfg = resolveConfig({});
  assert.deepEqual(cfg.randomEvents.map((e) => e.id), ['good-sleep', 'nightmare', 'small-joy']);
  assert.ok(cfg.randomEvents.every((e) => e.exclusiveGroup === ''), 'default events should not have a self-contradicting exclusive group');
  assert.equal(validateEventGroups(cfg.randomEvents), null);
});

test('exclusiveGroup: after a group hit, same-group members also consume the minute, second call in same minute does not re-roll', () => {
  const cfg = groupCfg({ a: { probability: 1 }, b: { probability: 0 } });
  const s1 = rollDailyEvents(baseState(), cfg, NOON, TZ);
  assert.equal(s1.activeEffects[0].eventId, 'a');
  const minuteKey = Math.floor(NOON / 60000);
  assert.equal(s1.eventLastMinute.a, minuteKey);
  assert.equal(s1.eventLastMinute.b, minuteKey, 'after a hit, same-group member b should also consume this minute');
  const s2 = rollDailyEvents(s1, cfg, NOON + 30e3, TZ);
  assert.deepEqual(s2, s1, 'second call in the same minute should not re-roll');
});

// --- effect lifetime = min(one day, until the next roll) ---

const lifetimeCfg = {
  randomEventsEnabled: true,
  randomEvents: [
    { id: 'morning', name: 'Morning', text: 'morning', cron: '0 9 * * *', probability: 1, cooldownDays: 0, durationMinutes: 1440, exclusiveGroup: '' },
    { id: 'evening', name: 'Evening', text: 'evening', cron: '0 21 * * *', probability: 1, cooldownDays: 0, durationMinutes: 1440, exclusiveGroup: '' },
  ],
};
const EVE = NINE_AM + 12 * 3600e3; // 2026-12-01 21:00 CST

test('effect lifetime: survives rounds that do NOT cast a die (cron mismatch / same minute)', () => {
  const s1 = rollDailyEvents(baseState(), lifetimeCfg, NINE_AM, TZ); // 09:00 morning hits
  assert.equal(s1.activeEffects.length, 1);
  assert.equal(s1.activeEffects[0].endsAt, NINE_AM + 1440 * 60e3, 'one-day cap from the hit');
  // 10:00 and the same minute again: no cron match / minute gate → no die → effect untouched
  const s2 = rollDailyEvents(s1, lifetimeCfg, NINE_AM + 3600e3, TZ);
  assert.deepEqual(s2.activeEffects, s1.activeEffects, 'no roll means no retirement');
  const s3 = rollDailyEvents(s2, lifetimeCfg, NINE_AM + 30e3, TZ);
  assert.equal(s3.activeEffects[0].endsAt, NINE_AM + 1440 * 60e3);
});

test('effect lifetime: a later roll retires the still-live prior effect at that instant, keeps the new one', () => {
  const s1 = rollDailyEvents(baseState(), lifetimeCfg, NINE_AM, TZ);
  const s2 = rollDailyEvents(s1, lifetimeCfg, EVE, TZ); // 21:00 evening hits → a die was cast
  assert.equal(s2.activeEffects.length, 2);
  assert.equal(s2.activeEffects[0].endsAt, EVE, 'prior effect ends at the next roll (21:00), NOT day2 09:00');
  assert.equal(s2.activeEffects[1].endsAt, EVE + 1440 * 60e3, 'new effect keeps its own full duration');
  assert.equal(s2.activeEffects[1].eventId, 'evening');
  const s3 = expireEvents(s2, EVE); // caller applies expireEvents right after the roll
  assert.equal(s3.activeEffects.length, 1, 'retired prior effect is dropped');
  assert.equal(s3.activeEffects[0].eventId, 'evening', 'the freshly rolled effect survives');
});

test('effect lifetime: a MISS still counts as a roll and retires the prior effect', () => {
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [
      { id: 'morning', name: 'M', text: 'm', cron: '0 9 * * *', probability: 1, cooldownDays: 0, durationMinutes: 1440, exclusiveGroup: '' },
      { id: 'noon-miss', name: 'N', text: 'n', cron: '0 12 * * *', probability: 0, cooldownDays: 0, durationMinutes: 1440, exclusiveGroup: '' },
    ],
  };
  const NOON1 = NINE_AM + 3 * 3600e3;
  const s1 = rollDailyEvents(baseState(), cfg, NINE_AM, TZ);
  const s2 = rollDailyEvents(s1, cfg, NOON1, TZ); // noon die cast, probability 0 → miss
  assert.equal(s2.activeEffects.length, 1, 'no new effect from the miss');
  assert.equal(s2.activeEffects[0].endsAt, NOON1, 'prior effect still retired at the miss roll');
  assert.equal(expireEvents(s2, NOON1).activeEffects.length, 0);
});

test('effect lifetime: a new roll never extends an effect that was already due', () => {
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [
      { id: 'short', name: 'S', text: 's', cron: '0 9 * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: '' },
      { id: 'night', name: 'G', text: 'g', cron: '0 21 * * *', probability: 1, cooldownDays: 0, durationMinutes: 1440, exclusiveGroup: '' },
    ],
  };
  const s1 = rollDailyEvents(baseState(), cfg, NINE_AM, TZ); // 09:00, endsAt 10:00
  const s2 = rollDailyEvents(s1, cfg, EVE, TZ); // 21:00 roll
  assert.equal(s2.activeEffects[0].endsAt, NINE_AM + 60 * 60e3, 'already-due effect is NOT pushed forward to 21:00');
});
