import test from 'node:test';
import assert from 'node:assert/strict';
import {
  round2, dampedDelta, applyMoodDeltas, approachShare, approachEmotions, mergeEmotionRegimes,
  pickEmotionTargets, normalizeShares, displayShares, sharpenEmotions, SHARPEN_RATIO, SHARPEN_MAX_GAMMA,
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

test('dampedDelta: g(d) = tanh(1.4·d), full precision (no intermediate rounding)', () => {
  near(dampedDelta(0.1), Math.tanh(0.14));
  near(dampedDelta(-0.1), -Math.tanh(0.14));
  near(dampedDelta(0.05), Math.tanh(0.07));
  near(dampedDelta(0.2), Math.tanh(0.28));
  near(dampedDelta(0.5), Math.tanh(0.7));
  near(dampedDelta(-0.5), -Math.tanh(0.7));
  assert.equal(dampedDelta(0), 0);
  near(dampedDelta(2), Math.tanh(1.4));
  near(dampedDelta(-2), -Math.tanh(1.4));
  assert.notEqual(dampedDelta(0.1), 0.14);
});

test('dampedDelta: smooth, odd, monotone, saturating below 1 (no 0.1 seam)', () => {
  for (const d of [0.01, 0.05, 0.1, 0.3, 0.7, 1]) {
    near(dampedDelta(-d), -dampedDelta(d));
    assert.ok(dampedDelta(d) > 0 && dampedDelta(d) < 1);
  }
  assert.ok(dampedDelta(0.2) > dampedDelta(0.1));
  assert.ok(dampedDelta(0.1) > dampedDelta(0.05));
  assert.ok(Math.abs(dampedDelta(0.1000001) - dampedDelta(0.1)) < 1e-6);
});

test('applyMoodDeltas: zero emotion can be awakened (full double inside, 2 decimals shown)', () => {
  const r = applyMoodDeltas(calm1, { joy: 0.1 });
  near(r.values.joy, Math.tanh(0.14));
  const v = displayShares(r.values);
  assert.equal(v.joy, 0.14);
  assert.equal(v.calm, 0.86);
  assert.equal(sum1(v), 1);
  assert.equal(r.applied, 1);
  assert.equal(r.ignored, 0);
});

test('applyMoodDeltas: simultaneous up and down (comfort: anger down, joy up)', () => {
  const start = { ...calm1, anger: 0.4, calm: 0.6 };
  const r = applyMoodDeltas(start, { anger: -0.1, joy: 0.1 });
  const v = displayShares(r.values);
  assert.equal(v.anger, 0.26);
  assert.equal(v.joy, 0.14);
  assert.equal(sum1(v), 1);
  near(r.values.calm, 0.6, 1e-9);
});

test('applyMoodDeltas: cap 3, extra emotions ignored', () => {
  const r = applyMoodDeltas(calm1, { joy: 0.1, fear: 0.05, anger: 0.05, disgust: 0.02 });
  assert.equal(r.applied, 3);
  assert.equal(r.ignored, 1);
  const v = displayShares(r.values);
  assert.equal(v.joy, 0.14);
  assert.equal(v.disgust, 0);
  assert.equal(sum1(v), 1);
});

test('applyMoodDeltas: calm ignored as a direct target', () => {
  const r = applyMoodDeltas(calm1, { calm: 0.5, joy: 0.1 });
  const v = displayShares(r.values);
  assert.equal(v.joy, 0.14);
  assert.equal(v.calm, 0.86);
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

test('approachShare: exponential, fast early and slow near target, never overshoots', () => {
  const t = 0.8;
  const s1 = approachShare(0.2, t, 1, 2);
  const s2 = approachShare(s1, t, 1, 2);
  assert.ok(s1 > 0.2 && s1 < t);
  assert.ok(s2 > s1 && s2 < t);
  assert.ok(s2 - s1 < s1 - 0.2);
  assert.equal(approachShare(0.2, t, 0, 2), 0.2);
});

test('approachShare: tau bounds and invalid input', () => {
  const a = approachShare(0.2, 0.8, 1, 0.0001);
  const b = approachShare(0.2, 0.8, 1, 99999);
  assert.ok(a >= b);
  assert.equal(approachShare(0.2, 0.8, 1, NaN), approachShare(0.2, 0.8, 1, 2));
});

test('approachEmotions: targeted emotions move, untargeted hold, calm is remainder', () => {
  const start = { ...calm1, anger: 0.2, calm: 0.8 };
  const r = approachEmotions(start, { anger: 0.6 }, 1, 2);
  assert.ok(r.anger > 0.2 && r.anger < 0.6);
  assert.equal(r.joy, 0);
  near(sum1(r), 1);
});

test('approachEmotions: cap 3 and 2-decimal display, no intermediate rounding', () => {
  const r = approachEmotions(calm1, { joy: 0.2, fear: 0.2, anger: 0.2, disgust: 0.2 }, 1, 2);
  assert.equal(r.disgust, 0);
  const v = displayShares(r);
  for (const x of Object.values(v)) assert.ok(Math.abs(x * 100 - Math.round(x * 100)) < 1e-9);
  assert.equal(sum1(v), 1);
});

test('approachEmotions: splitting dt preserves the exponential result (semigroup)', () => {
  const start = { ...calm1, joy: 0.1, sadness: 0.2, calm: 0.7 };
  const targets = { joy: 0.6 };
  const direct = approachEmotions(start, targets, 2, 1);
  const step1 = approachEmotions(start, targets, 1, 1);
  const step2 = approachEmotions(step1, targets, 1, 1);
  near(direct.joy, step2.joy, 1e-9);
  near(direct.calm, step2.calm, 1e-9);
});

test('pickEmotionTargets: only valid non-calm ids, at most 3', () => {
  assert.deepEqual(pickEmotionTargets({ joy: 0.5, anger: 0.2, calm: 0.3, junk: 1, fear: null }), ['joy', 'anger']);
  assert.equal(pickEmotionTargets({ joy: 0.1, sadness: 0.2, anger: 0.3, fear: 0.4 }).length, 3);
});

test('mergeEmotionRegimes: targeted approaches, untargeted decays, calm is remainder', () => {
  const start = { ...calm1, anger: 0.3, sadness: 0.3, calm: 0.4 };
  const approached = approachEmotions(start, { anger: 0.6 }, 1, 2);
  const decayed = { ...start, anger: 0.1, sadness: 0.1, calm: 0.8 }; // pretend half-life decay
  const r = mergeEmotionRegimes(approached, decayed, { anger: 0.6 });
  assert.equal(r.anger, approached.anger, 'targeted id keeps its approached value');
  assert.equal(r.sadness, decayed.sadness, 'untargeted id takes its decayed value');
  assert.equal(r.joy, 0);
  near(sum1(r), 1);
});

test('mergeEmotionRegimes: impossible sum is projected onto the nearest valid distribution', () => {
  const approached = { ...calm1, joy: 0.6, calm: 0.4 };
  const decayed = { ...calm1, sadness: 0.5, calm: 0.5 };
  const r = mergeEmotionRegimes(approached, decayed, { joy: 0.6 });
  near(sum1(r), 1, 1e-9);
  assert.ok(r.joy > 0 && r.sadness > 0);
  near(r.joy, 0.55, 1e-6);
  near(r.sadness, 0.45, 1e-6);
  assert.ok(r.calm >= 0);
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
