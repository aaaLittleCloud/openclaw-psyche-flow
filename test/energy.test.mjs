import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSleepinessCfg, advanceSleepiness, drainForReply } from '../src/energy.ts';

const HOUR = 3600_000;

test('sanitizeSleepinessCfg: non-object returns defaults, drainPerReplyChar clamped', () => {
  assert.deepEqual(sanitizeSleepinessCfg(null), { drainPerReplyChar: 0.01 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 9 }), { drainPerReplyChar: 1 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: -1 }), { drainPerReplyChar: 0 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 0.05 }), { drainPerReplyChar: 0.05 });
});

test('advanceSleepiness: signed rate nears the correct limit exponentially, fast early / slow near limit', () => {
  // rate=-1 (toward 0) from 30 over 1h → 100·(30/100)·e^-1 ≈ 11.04
  const down1 = advanceSleepiness(30, -1, 1);
  assert.ok(Math.abs(down1 - 11.036) < 0.02);
  const down2 = advanceSleepiness(down1, -1, 1);
  assert.ok(down2 < down1 && down2 > 0, 'keeps nearing 0 but slows');
  assert.ok(down2 < down1 * 0.5, 'gap to 0 shrinks by e^-1');
  // rate=+1 (toward 100) from 30 over 1h → 100 − 70·e^-1 ≈ 74.24
  const up1 = advanceSleepiness(30, 1, 1);
  assert.ok(Math.abs(up1 - 74.24) < 0.02);
  assert.ok(up1 > 30 && up1 < 100);
  assert.ok(100 - up1 < 100 - 30, 'gap to 100 shrinks');
});

test('advanceSleepiness: semigroup — splitting dt preserves the result', () => {
  const oneShot = advanceSleepiness(40, -0.5, 2);
  const split = advanceSleepiness(advanceSleepiness(40, -0.5, 0.5), -0.5, 1.5);
  assert.ok(Math.abs(oneShot - split) < 1e-9, 'approach(t1+t2) = approach(approach(t1), t2)');
});

test('advanceSleepiness: rate 0 holds, dt=0 holds, never overshoots, clamps rate to -1..1 and v to 0..100', () => {
  assert.equal(advanceSleepiness(30, 0, 5), 30, 'rate 0 holds regardless of dt');
  assert.equal(advanceSleepiness(30, -1, 0), 30, 'dt 0 holds');
  assert.ok(advanceSleepiness(95, 1, 5) < 100 && advanceSleepiness(95, 1, 5) > 95, 'positive rate nears 100 at moderate dt');
  assert.ok(advanceSleepiness(5, -1, 5) > 0 && advanceSleepiness(5, -1, 5) < 5, 'negative rate nears 0 at moderate dt');
  assert.ok(advanceSleepiness(95, 1, 100) <= 100 && advanceSleepiness(95, 1, 100) > 99.99, 'extreme dt nears 100, never overshoots');
  assert.ok(advanceSleepiness(5, -1, 100) >= 0 && advanceSleepiness(5, -1, 100) < 0.01, 'extreme dt nears 0, never overshoots');
  assert.ok(advanceSleepiness(30, 999, 1) === advanceSleepiness(30, 1, 1), 'rate clamped to 1');
  assert.ok(advanceSleepiness(30, -999, 1) === advanceSleepiness(30, -1, 1), 'rate clamped to -1');
  assert.equal(advanceSleepiness(30, -1, -5), 30, 'negative dt holds');
});

test('advanceSleepiness: magnitude of rate controls speed; invalid inputs are benign', () => {
  const slow = advanceSleepiness(30, -0.1, 1);
  const fast = advanceSleepiness(30, -1, 1);
  assert.ok(fast < slow, 'larger |rate| approaches faster');
  assert.equal(advanceSleepiness('x', -1, 1), advanceSleepiness(0, -1, 1), 'invalid current → 0');
  assert.equal(advanceSleepiness(30, 'x', 1), 30, 'invalid rate → holds');
  assert.ok(advanceSleepiness(30, -1, 'x') === 30, 'invalid dt → holds');
});

test('drainForReply: adds sleepiness per character (positive=sleepier), clamps, no mutation', () => {
  const cfg = { drainPerReplyChar: 0.01 };
  const st = { sleepiness: 25 };
  assert.ok(Math.abs(drainForReply(st, cfg, 1000) - 35) < 1e-9);
  assert.equal(st.sleepiness, 25);
  assert.equal(drainForReply({ sleepiness: 95 }, cfg, 20000), 100);
  assert.equal(drainForReply({ sleepiness: 25 }, cfg, -5), 25);
  // full double precision: no mid-flight rounding
  assert.ok(Math.abs(drainForReply({ sleepiness: 20 }, cfg, 3) - 20.03) < 1e-9);
});
