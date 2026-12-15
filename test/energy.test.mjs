import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSleepinessCfg, sanitizeSleepinessRate, advanceSleepiness, drainForReply,
  SLEEPINESS_RATE_MIN, SLEEPINESS_RATE_MAX,
} from '../src/energy.ts';

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

test('sanitizeSleepinessCfg: non-object returns defaults, drainPerReplyChar clamped', () => {
  assert.deepEqual(sanitizeSleepinessCfg(null), { drainPerReplyChar: 0.01 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 9 }), { drainPerReplyChar: 1 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: -1 }), { drainPerReplyChar: 0 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 0.05 }), { drainPerReplyChar: 0.05 });
});

test('sanitizeSleepinessRate: finite clamped to ±20/h, invalid → 0', () => {
  assert.equal(SLEEPINESS_RATE_MIN, -20);
  assert.equal(SLEEPINESS_RATE_MAX, 20);
  assert.equal(sanitizeSleepinessRate(-999), -20);
  assert.equal(sanitizeSleepinessRate(999), 20);
  assert.equal(sanitizeSleepinessRate(-5.5), -5.5);
  assert.equal(sanitizeSleepinessRate('x'), 0);
  assert.equal(sanitizeSleepinessRate(undefined), 0);
});

test('advanceSleepiness: integrates the model-defined rate linearly (positive = sleepier, negative = recover)', () => {
  // +4/h over 2 hours: 30 → 38
  const up = advanceSleepiness({ sleepiness: 30, sleepinessAt: T0, sleepinessRate: 4 }, T0 + 2 * HOUR);
  assert.ok(Math.abs(up.sleepiness - 38) < 1e-9);
  assert.equal(up.sleepinessAt, T0 + 2 * HOUR);
  // -10/h over 2 hours: 30 → 10
  const down = advanceSleepiness({ sleepiness: 30, sleepinessAt: T0, sleepinessRate: -10 }, T0 + 2 * HOUR);
  assert.ok(Math.abs(down.sleepiness - 10) < 1e-9);
  // rate 0 holds steady
  assert.equal(advanceSleepiness({ sleepiness: 30, sleepinessAt: T0, sleepinessRate: 0 }, T0 + 5 * HOUR).sleepiness, 30);
});

test('advanceSleepiness: rate is model-owned — no schedule items/timezone needed; invalid rate holds steady', () => {
  // Even with schedule-looking fields present, only sleepinessRate drives the change.
  const r = advanceSleepiness(
    { sleepiness: 30, sleepinessAt: T0, sleepinessRate: 3, scheduleItems: [{ title: 'Sleep' }] },
    T0 + HOUR,
  );
  assert.ok(Math.abs(r.sleepiness - 33) < 1e-9);
  const noRate = advanceSleepiness({ sleepiness: 30, sleepinessAt: T0 }, T0 + HOUR);
  assert.equal(noRate.sleepiness, 30, 'missing/invalid rate → no drift');
});

test('advanceSleepiness: clamped to 0..100, 7-day integration cap, clock does not go backwards, invalid input safe', () => {
  assert.equal(advanceSleepiness({ sleepiness: 5, sleepinessAt: T0, sleepinessRate: -20 }, T0 + 2 * HOUR).sleepiness, 0);
  assert.equal(advanceSleepiness({ sleepiness: 500, sleepinessAt: T0, sleepinessRate: -20 }, T0 + 2 * HOUR).sleepiness, 60, '500 clamps to 100, then -20/h × 2h → 60');
  // now ≤ sleepinessAt: no change, sleepinessAt keeps the later value
  const back = advanceSleepiness({ sleepiness: 60, sleepinessAt: T0 + HOUR, sleepinessRate: 10 }, T0);
  assert.equal(back.sleepiness, 60);
  assert.equal(back.sleepinessAt, T0 + HOUR);
  assert.equal(advanceSleepiness(null, 1000).sleepiness, 0);
  assert.equal(advanceSleepiness({ sleepiness: 'x', sleepinessAt: 0 }, 1000).sleepiness, 0);
  // 30 days at +10/h would be 7200, but capped at 7 days → clamp to 100
  assert.equal(advanceSleepiness({ sleepiness: 0, sleepinessAt: T0, sleepinessRate: 10 }, T0 + 30 * 24 * HOUR).sleepiness, 100);
  // cap exactness: 8 days at -2/h → only 7 days integrated = -336 → still clamps low, use a gentle positive rate
  const capped = advanceSleepiness({ sleepiness: 0, sleepinessAt: T0, sleepinessRate: 0.5 }, T0 + 8 * 24 * HOUR);
  assert.ok(Math.abs(capped.sleepiness - 0.5 * 7 * 24) < 1e-6, 'integration capped at 7 days');
});

test('drainForReply: adds sleepiness per character (positive=sleepier) and clamps 0..100, does not mutate input', () => {
  const cfg = { drainPerReplyChar: 0.01 };
  const st = { sleepiness: 25 };
  assert.ok(Math.abs(drainForReply(st, cfg, 1000) - 35) < 1e-9);
  assert.equal(st.sleepiness, 25);
  assert.equal(drainForReply({ sleepiness: 95 }, cfg, 20000), 100);
  assert.equal(drainForReply({ sleepiness: 25 }, cfg, -5), 25);
  assert.equal(drainForReply({ sleepiness: 90 }, cfg, 10000), 100);
});
