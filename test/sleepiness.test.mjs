import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SLEEPINESS_CFG, sanitizeSleepinessCfg, circadianContribution,
  displaySleepiness, advanceHomeostatic, fatiguePoints, addFatigue,
} from '../src/model/sleepiness.ts';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('config sanitize: defaults, clamp', () => {
  const c = sanitizeSleepinessCfg({ drainPerChar: 5, circadianPeakHour: 99 });
  assert.equal(c.drainPerChar, 1);
  assert.equal(c.circadianPeakHour, 23);
  assert.equal(c.circadianAmplitude, DEFAULT_SLEEPINESS_CFG.circadianAmplitude);
});

test('circadian: peaks at peakHour, troughs 12h away, zero amplitude disables', () => {
  const cfg = sanitizeSleepinessCfg({ circadianAmplitude: 10, circadianPeakHour: 4 });
  close(circadianContribution(4, cfg), 10);
  close(circadianContribution(16, cfg), -10);
  const off = sanitizeSleepinessCfg({ circadianAmplitude: 0 });
  close(circadianContribution(4, off), 0);
});

test('displaySleepiness = S + circadian, clamped 0..100', () => {
  const cfg = sanitizeSleepinessCfg({ circadianAmplitude: 10, circadianPeakHour: 4 });
  close(displaySleepiness(50, 4, cfg), 60);
  assert.equal(displaySleepiness(98, 4, cfg), 100);
  assert.equal(displaySleepiness(2, 16, cfg), 0);
});

test('homeostatic approach: semigroup-safe, never overshoots, rate 0 holds', () => {
  const full = advanceHomeostatic(20, 0.5, 2);
  const split = advanceHomeostatic(advanceHomeostatic(20, 0.5, 0.5), 0.5, 1.5);
  close(full, split, 1e-9);
  assert.equal(advanceHomeostatic(20, 0, 5), 20);
  assert.ok(advanceHomeostatic(20, 1, 100) <= 100);
  assert.ok(advanceHomeostatic(90, -1, 5) > 0, 'finite time never reaches 0 exactly');
});

test('fatigue bills each medium once; voice is not double-counted', () => {
  const cfg = sanitizeSleepinessCfg({});
  const p = fatiguePoints({ textLength: 100, voiceChars: 50, stickerCount: 2, mediaCount: 1 }, cfg);
  close(p, 100 * 0.02 + 50 * 0.02 + 2 * 0.01 + 1 * 0.5);
});

test('addFatigue clamps to 100 and ignores negatives', () => {
  const cfg = sanitizeSleepinessCfg({});
  assert.equal(addFatigue(99, { textLength: 10000 }, cfg), 100);
  close(addFatigue(20, { textLength: -100 }, cfg), 20);
});
