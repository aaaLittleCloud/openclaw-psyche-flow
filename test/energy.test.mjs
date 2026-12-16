import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSleepinessCfg, approachSleepiness, drainForReply } from '../src/energy.ts';

const HOUR = 3600_000;

test('sanitizeSleepinessCfg: non-object returns defaults, drainPerReplyChar clamped', () => {
  assert.deepEqual(sanitizeSleepinessCfg(null), { drainPerReplyChar: 0.01 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 9 }), { drainPerReplyChar: 1 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: -1 }), { drainPerReplyChar: 0 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 0.05 }), { drainPerReplyChar: 0.05 });
});

test('approachSleepiness: exponential toward target, fast early / slow near target', () => {
  // from 30 toward 10, tau=1h over 1h → 10+20·e^-1 ≈ 17.36
  const s1 = approachSleepiness(30, 10, 1, 1);
  assert.ok(Math.abs(s1 - 17.36) < 0.02);
  const s2 = approachSleepiness(s1, 10, 1, 1);
  assert.ok(s2 < s1 && s2 > 10, 'keeps approaching but slows');
  assert.ok(s2 - 10 < s1 - 10, 'gap shrinks');
});

test('approachSleepiness: dt=0 holds, never overshoots, clamps 0..100 and 2 decimals', () => {
  assert.equal(approachSleepiness(30, 10, 0, 1), 30);
  assert.equal(approachSleepiness(95, 100, 100, 1), 100);
  assert.equal(approachSleepiness(5, 0, 100, 1), 0);
  assert.ok(approachSleepiness(30, 10, -5, 1) >= 0);
  const r = approachSleepiness(30, 10, 1, 1);
  assert.ok(Math.abs(r * 100 - Math.round(r * 100)) < 1e-9, 'two decimals');
});

test('approachSleepiness: tau bounds and invalid input', () => {
  const fast = approachSleepiness(30, 10, 1, 0.0001);
  const slow = approachSleepiness(30, 10, 1, 99999);
  assert.ok(fast <= slow, 'smaller tau approaches faster (lower sleepiness here)');
  assert.equal(approachSleepiness(30, 10, 1, NaN), approachSleepiness(30, 10, 1, 2));
  // invalid current clamps to 0, then approaches the target (not an error)
  assert.ok(approachSleepiness('x', 10, 1, 1) > 0 && approachSleepiness('x', 10, 1, 1) < 10);
});

test('drainForReply: adds sleepiness per character (positive=sleepier), clamps, 2 decimals, no mutation', () => {
  const cfg = { drainPerReplyChar: 0.01 };
  const st = { sleepiness: 25 };
  assert.ok(Math.abs(drainForReply(st, cfg, 1000) - 35) < 1e-9);
  assert.equal(st.sleepiness, 25);
  assert.equal(drainForReply({ sleepiness: 95 }, cfg, 20000), 100);
  assert.equal(drainForReply({ sleepiness: 25 }, cfg, -5), 25);
  const r = drainForReply({ sleepiness: 20 }, cfg, 3);
  assert.ok(Math.abs(r * 100 - Math.round(r * 100)) < 1e-9, 'two decimals');
});
