import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCron, cronMatches, sanitizeEvents, ensureEventIds,
  validateEventGroups, sanitizeEmotionDelta, rollEvents, expireEffects, hazardRecovery,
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

test('hazardRecovery: smooth spontaneous recovery replaces the hard cooldown gate', () => {
  const DAY = 86_400_000;
  // No cooldown -> no habituation -> full hazard always.
  assert.equal(hazardRecovery(0, 0), 1);
  assert.equal(hazardRecovery(10 * DAY, 0), 1);
  // Just fired -> suppressed; one tau -> 1-1/e; grows monotonically toward 1.
  assert.equal(hazardRecovery(0, 1), 0);
  assert.ok(Math.abs(hazardRecovery(DAY, 1) - (1 - Math.exp(-1))) < 1e-12);
  assert.ok(hazardRecovery(0.5 * DAY, 1) < hazardRecovery(DAY, 1));
  assert.ok(hazardRecovery(2 * DAY, 1) > hazardRecovery(DAY, 1));
  assert.ok(hazardRecovery(1e12, 1) > 0.999999);
  // Defensive: non-finite / negative degrades safely.
  assert.equal(hazardRecovery(NaN, 1), 1);
  assert.equal(hazardRecovery(-DAY, 1), 0);
});

test('rollEvents: habituated event recovers — suppressed right after a hit, fires after long recovery', () => {
  // probability=1, cooldown=1 day: immediately after a hit the recovered hazard
  // is ~0 (no re-fire), after 3 days it is >0.95 (near-certain re-fire).
  const ev = { id: 'e', name: 'E', text: 't', cron: '* * * * *', probability: 1,
    cooldownDays: 1, durationMinutes: 60, exclusiveGroup: '', emotionDelta: { joy: 0.2 }, sleepinessDelta: 0 };
  const cfg = { randomEventsEnabled: true, randomEvents: [ev] };
  const t0 = Date.UTC(2026, 0, 5, 12, 0);
  const first = rollEvents(defaultAgentState('a'), cfg, t0, 'UTC');
  assert.equal(first.fired.length, 1, 'first opportunity fires at h=1');
  // ~1 minute later: within recovery, hazard ≈ 0.0007 -> should not re-fire.
  const soon = { eventLastHit: first.eventLastHit, eventLastMinute: {} };
  const second = rollEvents({ ...defaultAgentState('a'), ...soon }, cfg, t0 + 60_000, 'UTC');
  assert.equal(second.fired.length, 0, 'just-hit event is habituation-suppressed');
  // 5 days later: fully recovered -> fires again.
  const late = { eventLastHit: first.eventLastHit, eventLastMinute: {} };
  const third = rollEvents({ ...defaultAgentState('a'), ...late }, cfg, t0 + 5 * 86_400_000, 'UTC');
  assert.equal(third.fired.length, 1, 'fully recovered event fires again');
});

test('rollEvents: exclusive group is a competing-risks set, not array-order priority', () => {
  // Two group members with h=1 and h=0: the h=1 cause must win regardless of
  // array position (old first-hit-wins would pick whichever came first where h>0).
  const mk = (id, probability) => ({ id, name: id, text: 't', cron: '* * * * *', probability,
    cooldownDays: 0, durationMinutes: 60, exclusiveGroup: 'g', emotionDelta: {}, sleepinessDelta: 0 });
  const cfg = { randomEventsEnabled: true, randomEvents: [mk('zero', 0), mk('sure', 1)] };
  const now = Date.UTC(2026, 0, 5, 12, 0);
  for (let i = 0; i < 20; i += 1) {
    const r = rollEvents(defaultAgentState('a'), cfg, now, 'UTC');
    assert.equal(r.fired.length, 1, 'exactly one cause fires');
    assert.equal(r.fired[0].eventId, 'sure', 'the h=1 cause wins every draw');
  }
  // All-zero group: survival is certain, nothing fires.
  const none = { randomEventsEnabled: true, randomEvents: [mk('a', 0), mk('b', 0)] };
  assert.equal(rollEvents(defaultAgentState('a'), none, now, 'UTC').fired.length, 0);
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
