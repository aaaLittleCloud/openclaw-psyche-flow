import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCron, cronMatches, sanitizeEvents, ensureEventIds,
  validateEventGroups, sanitizeEmotionDelta, rollEvents, expireEffects,
} from '../src/events.ts';
import { defaultAgentState } from '../src/state.ts';

test('parseCron: standard minute hour dom month dow; lists, ranges, steps; dow mutually exclusive with dom', () => {
  assert.ok(parseCron('* * * * *'));
  assert.ok(parseCron('0 9 * * 1-5'), 'dow 1-5 = weekdays');
  assert.ok(parseCron('*/15 * * * *'));
  assert.ok(parseCron('0 9 * 1 1'), 'month may combine with dow');
  assert.equal(parseCron('0 9 1 * 1'), null, 'day-of-month set + day-of-week set → invalid');
  assert.equal(parseCron('bad'), null);
});

test('cronMatches uses standard field order with local weekday/date', () => {
  const now = Date.UTC(2026, 0, 5, 12, 0); // Monday 2026-01-05 12:00 UTC
  assert.ok(cronMatches('0 12 * * 1', now, 'UTC'), 'last field is day-of-week');
  assert.ok(!cronMatches('0 13 * * 1', now, 'UTC'));
  assert.ok(cronMatches('0 12 5 1 *', now, 'UTC'), 'day-of-month 5 + month 1');
  assert.ok(!cronMatches('0 12 6 1 *', now, 'UTC'));
});

test('sanitizeEmotionDelta keeps all eight ids, clamps −1..1', () => {
  const d = sanitizeEmotionDelta({ joy: 5, fear: -5, trust: 0.3, bogus: 1 });
  assert.equal(d.joy, 1);
  assert.equal(d.fear, -1);
  assert.equal(d.trust, 0.3);
  assert.equal(d.bogus, undefined);
});

test('ensureEventIds gives stable ids for missing ones', () => {
  const a = ensureEventIds([{ name: 'x', cron: '0 9 * * *', text: 't' }]);
  const b = ensureEventIds([{ name: 'x', cron: '0 9 * * *', text: 't' }]);
  assert.equal(a[0].id, b[0].id);
  assert.ok(a[0].id.startsWith('ev-'));
});

test('validateEventGroups rejects cron mismatch and probability sum > 1', () => {
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.5 },
  ])?.ok, false);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 10 * * *', probability: 0.3 },
  ])?.ok, false);
});

test('sanitizeEvents rescales exclusive group probabilities to ≤1', () => {
  const evs = sanitizeEvents([
    { id: 'a', name: 'a', text: 'a', cron: '0 9 * * *', exclusiveGroup: 'g', probability: 0.8 },
    { id: 'b', name: 'b', text: 'b', cron: '0 9 * * *', exclusiveGroup: 'g', probability: 0.8 },
  ]);
  const sum = evs.reduce((s, e) => s + e.probability, 0);
  assert.ok(sum <= 1 + 1e-9);
});

test('rollEvents is disabled when switch off; returns bookkeeping without mutating state', () => {
  const st = defaultAgentState('a');
  const snapshot = JSON.stringify(st);
  const r = rollEvents(st, { randomEventsEnabled: false }, Date.now(), 'UTC');
  assert.equal(r.fired.length, 0);
  assert.equal(JSON.stringify(st), snapshot, 'input untouched');
});

test('rollEvents fires at most once per matching minute (eventLastMinute gate)', () => {
  const st = defaultAgentState('a');
  const ev = { id: 'e', name: 'E', text: 'text', cron: '* * * * *', probability: 1,
    cooldownDays: 0, durationMinutes: 60, exclusiveGroup: '', emotionDelta: { joy: 0.2 }, sleepinessDelta: 5 };
  const cfg = { randomEventsEnabled: true, randomEvents: [ev] };
  const now = Date.UTC(2026, 0, 5, 12, 30);
  const first = rollEvents(st, cfg, now, 'UTC');
  assert.equal(first.fired.length, 1);
  assert.ok(first.fired[0].effect.endsAt > now);
  const withRecords = { ...st, eventLastMinute: first.eventLastMinute, eventLastHit: first.eventLastHit };
  const second = rollEvents(withRecords, cfg, now, 'UTC');
  assert.equal(second.fired.length, 0, 'same minute does not re-fire');
});

test('expireEffects drops ended effects', () => {
  const now = 1000;
  const effects = [
    { eventId: 'a', id: 'a', name: 'A', text: 'x', endsAt: 2000 },
    { eventId: 'b', id: 'b', name: 'B', text: 'y', endsAt: 500 },
  ];
  const live = expireEffects(effects, now);
  assert.equal(live.length, 1);
  assert.equal(live[0].id, 'a');
});
