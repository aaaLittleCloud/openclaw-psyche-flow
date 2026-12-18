import test from 'node:test';
import assert from 'node:assert/strict';
import {
  round2, dampedDelta, applyMoodDeltas, normalizeShares, displayShares, sharpenEmotions,
  SHARPEN_RATIO, SHARPEN_MAX_GAMMA,
} from '../src/mood-math.ts';

const calm1 = {
  joy: 0, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0, calm: 1,
};

const sum1 = (v) => Object.values(v).reduce((a, b) => a + b, 0);
const near = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} should equal ${b}`);

test('round2: two decimals, invalid → 0', () => {
  assert.equal(round2(0.145), 0.15);
  assert.equal(round2(0.144), 0.14);
  assert.equal(round2(1), 1);
  assert.equal(round2(NaN), 0);
  assert.equal(round2(undefined), 0);
});

const g = (d) => Math.tanh(2.5 * d) / Math.tanh(2.5);

test('dampedDelta: g(d) = tanh(2.5·d) / tanh(2.5), full precision (no intermediate rounding)', () => {
  near(dampedDelta(0.1), g(0.1));
  near(dampedDelta(-0.1), -g(0.1));
  near(dampedDelta(0.05), g(0.05));
  near(dampedDelta(0.2), g(0.2));
  near(dampedDelta(0.5), g(0.5));
  near(dampedDelta(-0.5), -g(0.5));
  assert.equal(dampedDelta(0), 0);
  near(dampedDelta(2), 1);
  near(dampedDelta(-2), -1);
  assert.notEqual(dampedDelta(0.1), 0.14);
});

test('dampedDelta: smooth, odd, monotone, full strength at ±1 (no 0.1 seam)', () => {
  for (const d of [0.01, 0.05, 0.1, 0.3, 0.7, 1]) {
    near(dampedDelta(-d), -dampedDelta(d));
    assert.ok(dampedDelta(d) > 0 && dampedDelta(d) <= 1);
  }
  assert.equal(dampedDelta(1), 1);
  assert.ok(dampedDelta(0.2) > dampedDelta(0.1));
  assert.ok(dampedDelta(0.1) > dampedDelta(0.05));
  assert.ok(Math.abs(dampedDelta(0.1000001) - dampedDelta(0.1)) < 1e-6);
});

test('applyMoodDeltas: zero emotion can be awakened (full double inside, 2 decimals shown)', () => {
  const r = applyMoodDeltas(calm1, { joy: 0.1 });
  near(r.values.joy, g(0.1));
  const v = displayShares(r.values);
  assert.equal(v.joy, 0.25);
  assert.equal(v.calm, 0.75);
  assert.equal(sum1(v), 1);
  assert.equal(r.applied, 1);
  assert.equal(r.ignored, 0);
});

test('applyMoodDeltas: simultaneous up and down (comfort: anger down, joy up)', () => {
  const start = { ...calm1, anger: 0.4, calm: 0.6 };
  const r = applyMoodDeltas(start, { anger: -0.1, joy: 0.1 });
  const v = displayShares(r.values);
  assert.equal(v.anger, 0.15);
  assert.equal(v.joy, 0.25);
  assert.equal(sum1(v), 1);
  near(r.values.calm, 0.6, 1e-9);
});

test('applyMoodDeltas: cap 3, extra emotions ignored', () => {
  const r = applyMoodDeltas(calm1, { joy: 0.1, fear: 0.05, anger: 0.05, disgust: 0.02 });
  assert.equal(r.applied, 3);
  assert.equal(r.ignored, 1);
  const v = displayShares(r.values);
  assert.equal(v.joy, 0.25);
  assert.equal(v.disgust, 0);
  assert.equal(sum1(v), 1);
});

test('applyMoodDeltas: calm ignored as a direct target', () => {
  const r = applyMoodDeltas(calm1, { calm: 0.5, joy: 0.1 });
  const v = displayShares(r.values);
  assert.equal(v.joy, 0.25);
  assert.equal(v.calm, 0.75);
  assert.equal(r.applied, 1);
});

test('applyMoodDeltas: increase limited by available calm', () => {
  const start = { ...calm1, joy: 0.8, calm: 0.2 };
  const r = applyMoodDeltas(start, { joy: 0.5 });
  const v = displayShares(r.values);
  assert.ok(v.calm >= 0);
  assert.equal(sum1(v), 1);
  assert.ok(r.values.joy <= 1);
});

test('applyMoodDeltas: unknown ids and non-finite deltas ignored', () => {
  const r = applyMoodDeltas(calm1, { evil: 0.5, joy: 'abc' });
  assert.equal(r.applied, 0);
  assert.equal(sum1(r.values), 1);
});

test('applyMoodDeltas: display boundary has at most 2 decimals and sums to exactly 1', () => {
  const r = applyMoodDeltas(calm1, { joy: 0.03, sadness: 0.07, fear: 0.11 });
  const v = displayShares(r.values);
  for (const x of Object.values(v)) {
    assert.ok(Math.abs(x * 100 - Math.round(x * 100)) < 1e-9);
  }
  assert.equal(sum1(v), 1);
});

test('normalizeShares: full precision, sum 1; displayShares gives 2-decimal calm remainder', () => {
  const n = normalizeShares({ joy: 0.333, sadness: 0.333, anger: 0.333 });
  near(sum1(n), 1);
  near(n.joy, 0.333);
  near(n.calm, 0.001);
  const shown = displayShares(n);
  assert.equal(shown.calm, 0.01);
  assert.equal(sum1(shown), 1);
  const m = displayShares(normalizeShares({ joy: 0.1 }));
  assert.equal(m.calm, 0.9);
});

test('normalizeShares: projects an over-full non-calm vector onto the simplex', () => {
  const n = normalizeShares({ joy: 0.8, sadness: 0.8 });
  near(sum1(n), 1, 1e-9);
  near(n.joy, 0.5, 1e-6);
  near(n.sadness, 0.5, 1e-6);
  const mixed = normalizeShares({ joy: 0.9, sadness: 0.5, anger: 0.2 });
  near(sum1(mixed), 1, 1e-9);
  assert.ok(mixed.joy > mixed.sadness && mixed.sadness > mixed.anger);
  assert.ok(Object.values(mixed).every((v) => v >= 0));
});

test('sharpenEmotions: a near-tie is separated once to ratio RATIO, order and calm preserved', () => {
  const start = { ...calm1, joy: 0.35, sadness: 0.33, anger: 0.32, fear: 0, calm: 0 };
  const out = sharpenEmotions(start);
  const [first, second, third] = ['joy', 'sadness', 'anger'].map((id) => out[id]);
  assert.ok(first > second && second > third, 'power law keeps the ranking');
  near(first / second, SHARPEN_RATIO, 1e-9);
  near(sum1(out), 1, 1e-12);
  near(out.calm, start.calm, 1e-12);
  assert.equal(start.joy, 0.35, 'input not mutated');
});

test('sharpenEmotions: already-distinct, single emotion and all-calm are no-ops', () => {
  const distinct = { ...calm1, joy: 0.6, anger: 0.2, calm: 0.2 };
  near(sharpenEmotions(distinct).joy, 0.6, 1e-12);
  const one = { ...calm1, joy: 0.5, calm: 0.5 };
  near(sharpenEmotions(one).joy, 0.5, 1e-12);
  near(sharpenEmotions(calm1).calm, 1, 1e-12);
});

test('sharpenEmotions: exact tie is left finite (gamma capped), idempotent on a split distribution', () => {
  const tie = { ...calm1, joy: 0.3, sadness: 0.3, calm: 0.4 };
  const tied = sharpenEmotions(tie);
  near(tied.joy, tied.sadness, 1e-12);
  assert.ok(Object.values(tied).every(Number.isFinite));
  const split = sharpenEmotions({ ...calm1, joy: 0.35, sadness: 0.33, anger: 0.32 });
  near(sharpenEmotions(split).joy, split.joy, 1e-12, 'already at RATIO → no-op');
  assert.equal(SHARPEN_MAX_GAMMA, 5);
});

test('displayShares: always 8 two-decimal shares summing to exactly 1', () => {
  const v = displayShares({ joy: 0.145, sadness: 0.145, anger: 0.145, fear: 0.145, disgust: 0.145, surprise: 0.145, contempt: 0.13 });
  assert.equal(Object.keys(v).length, 8);
  assert.equal(sum1(v), 1);
  for (const x of Object.values(v)) assert.ok(Math.abs(x * 100 - Math.round(x * 100)) < 1e-9);
});
