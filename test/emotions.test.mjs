import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMOTION_IDS, EMOTION_NAMES, DEFAULT_EMOTIONS, sanitizeEmotionConfig,
  advanceEmotions, normalizeEmotions, applyEmotionGrowth, topEmotions,
  parseConfidence,
} from '../src/emotions.ts';

const H = 3600e3;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

const NEUTRAL = {
  calm: 1, joy: 0, surprise: 0, sadness: 0,
  anger: 0, fear: 0, disgust: 0, contempt: 0,
};
const DEFAULT_CATS = sanitizeEmotionConfig(null).categories;
const sum = (v) => Object.values(v).reduce((a, b) => a + b, 0);

test('EMOTION_IDS / EMOTION_NAMES / DEFAULT_EMOTIONS: 8 kinds, fully calm, sum to 1', () => {
  assert.deepEqual(EMOTION_IDS, ['joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt']);
  assert.equal(EMOTION_NAMES.joy, 'Joy');
  assert.equal(EMOTION_NAMES.calm, 'Calm');
  const d = DEFAULT_EMOTIONS();
  assert.deepEqual(d, NEUTRAL);
  assert.ok(Math.abs(sum(d) - 1) < 1e-12);
  // returns a new object each time
  assert.notStrictEqual(DEFAULT_EMOTIONS(), DEFAULT_EMOTIONS());
});

test('sanitizeEmotionConfig: default/non-object → §2 full defaults (no blend field)', () => {
  const out = sanitizeEmotionConfig(null);
  assert.equal(out.updateEnabled, true);
  assert.equal(out.debounceMinutes, 2);
  assert.equal(out.timeoutMs, 8000);
  assert.equal(out.minConfidence, 50);
  assert.equal(out.minTurns, 3);
  assert.equal('blend' in out, false, 'blend field removed');
  assert.deepEqual(out.categories, [
    { id: 'joy', name: 'Joy', halfLifeHours: 4 },
    { id: 'sadness', name: 'Sadness', halfLifeHours: 6 },
    { id: 'anger', name: 'Anger', halfLifeHours: 1.5 },
    { id: 'calm', name: 'Calm', halfLifeHours: null },
    { id: 'fear', name: 'Fear', halfLifeHours: 2 },
    { id: 'disgust', name: 'Disgust', halfLifeHours: 3 },
    { id: 'surprise', name: 'Surprise', halfLifeHours: 0.5 },
    { id: 'contempt', name: 'Contempt', halfLifeHours: 4 },
  ]);
});

test('sanitizeEmotionConfig: numeric clamping and partial categories override (calm always null, no baseline field)', () => {
  const out = sanitizeEmotionConfig({
    updateEnabled: 'x', debounceMinutes: 0, timeoutMs: 1,
    categories: [
      { id: 'joy', halfLifeHours: 0 },
      { id: 'calm', halfLifeHours: 9, name: 'Serene' },
      { id: 'xxx' },
      null,
    ],
  });
  assert.equal(out.updateEnabled, true);
  assert.equal(out.debounceMinutes, 0.05); // lower bound relaxed to 0.05 (0 gets clamped)
  assert.equal(out.timeoutMs, 1000);
  assert.equal(out.categories.length, 8);
  const joy = out.categories.find((c) => c.id === 'joy');
  assert.equal(joy.halfLifeHours, 0.1);
  const calm = out.categories.find((c) => c.id === 'calm');
  assert.equal(calm.halfLifeHours, null);
  assert.equal(calm.name, 'Serene');
  // unknown ids dropped, missing ids filled with defaults
  assert.equal(out.categories.some((c) => c.id === 'xxx'), false);
  assert.equal(out.categories.find((c) => c.id === 'anger').halfLifeHours, 1.5);
});

test('sanitizeEmotionConfig: debounceMinutes lower bound 0.05 (sub-minute debounce for test mode)', () => {
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 0.05 }).debounceMinutes, 0.05);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 0.01 }).debounceMinutes, 0.05);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 100000 }).debounceMinutes, 1440);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 2.5 }).debounceMinutes, 2.5);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 'x' }).debounceMinutes, 2);
  assert.equal(sanitizeEmotionConfig(null).debounceMinutes, 2);
});

test('sanitizeEmotionConfig: minConfidence 0..100 default 50', () => {
  assert.equal(sanitizeEmotionConfig(null).minConfidence, 50);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 0 }).minConfidence, 0);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 50 }).minConfidence, 50);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 100 }).minConfidence, 100);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 101 }).minConfidence, 100);
  assert.equal(sanitizeEmotionConfig({ minConfidence: -5 }).minConfidence, 0);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 'x' }).minConfidence, 50);
});

test('sanitizeEmotionConfig: minTurns 1..50 default 3', () => {
  assert.equal(sanitizeEmotionConfig(null).minTurns, 3);
  assert.equal(sanitizeEmotionConfig({ minTurns: 1 }).minTurns, 1);
  assert.equal(sanitizeEmotionConfig({ minTurns: 50 }).minTurns, 50);
  assert.equal(sanitizeEmotionConfig({ minTurns: 0 }).minTurns, 1);
  assert.equal(sanitizeEmotionConfig({ minTurns: 100 }).minTurns, 50);
  assert.equal(sanitizeEmotionConfig({ minTurns: 'x' }).minTurns, 3);
  assert.equal(sanitizeEmotionConfig({ minTurns: 2.6 }).minTurns, 3);
});

test('parseConfidence: 0..100 clamp, invalid → 0', () => {
  assert.equal(parseConfidence(0), 0);
  assert.equal(parseConfidence(50), 50);
  assert.equal(parseConfidence(100), 100);
  assert.equal(parseConfidence(101), 100);
  assert.equal(parseConfidence(-3), 0);
  assert.equal(parseConfidence(12.7), 12.7);
  assert.equal(parseConfidence('60'), 60);
  assert.equal(parseConfidence('x'), 0);
  assert.equal(parseConfidence(null), 0);
  assert.equal(parseConfidence(undefined), 0);
  assert.equal(parseConfidence(NaN), 0);
  assert.equal(parseConfidence(Infinity), 0);
});

test('advanceEmotions: non-calm emotions decay exponentially by half-life to 0 (no baseline)', () => {
  const values = { ...DEFAULT_EMOTIONS(), surprise: 0.50 };
  const r = advanceEmotions(DEFAULT_CATS, values, T0, T0 + 0.5 * H);
  assert.ok(Math.abs(r.values.surprise - 0.25) < 1e-9, 'halved after one half-life');
  assert.equal(r.updatedAt, T0 + 0.5 * H);
  assert.ok(Math.abs(sum(r.values) - 1) < 1e-9);
  const r2 = advanceEmotions(DEFAULT_CATS, r.values, r.updatedAt, r.updatedAt + 0.5 * H);
  assert.ok(Math.abs(r2.values.surprise - 0.125) < 1e-9);
  const r3 = advanceEmotions(DEFAULT_CATS, values, T0, T0 + 100 * 24 * H);
  assert.ok(r3.values.surprise < 1e-9, 'approaches 0 over a long time (no fallback to a non-zero baseline)');
  assert.ok(Math.abs(sum(r3.values) - 1) < 1e-9);
});

test('advanceEmotions: calm = remainder renormalized, missing values as 0, now≤updatedAt no decay', () => {
  const values = { ...DEFAULT_EMOTIONS(), calm: 0.2, anger: 0.5 };
  const r = advanceEmotions(DEFAULT_CATS, values, T0, T0);
  assert.ok(Math.abs(r.values.calm - 0.5) < 1e-9);
  assert.ok(Math.abs(r.values.anger - 0.5) < 1e-9);
  assert.ok(Math.abs(sum(r.values) - 1) < 1e-9);
  const r2 = advanceEmotions(DEFAULT_CATS, null, T0, T0 + 1 * H);
  assert.ok(Math.abs(r2.values.calm - 1) < 1e-9);
  assert.ok(Math.abs(sum(r2.values) - 1) < 1e-9);
  const r3 = advanceEmotions(DEFAULT_CATS, { ...DEFAULT_EMOTIONS(), surprise: 0.5 }, T0 + 10 * H, T0);
  assert.equal(r3.updatedAt, T0 + 10 * H, 'updatedAt stays monotonic on clock rollback (does not go back to the earlier now)');
  assert.ok(Math.abs(r3.values.surprise - 0.5) < 1e-9);
});

test('normalizeEmotions: sums to 1, all-0 → fully calm, negatives clamped to 0, missing as 0', () => {
  const out = normalizeEmotions({ joy: 2, calm: 0 });
  assert.equal(out.joy, 1);
  assert.equal(out.calm, 0);
  assert.deepEqual(normalizeEmotions(null), NEUTRAL);
  assert.deepEqual(normalizeEmotions({}), NEUTRAL);
  assert.deepEqual(normalizeEmotions({ joy: -5, calm: 1 }), {
    joy: 0, sadness: 0, anger: 0, calm: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0,
  });
  const part = normalizeEmotions({ joy: 1, sadness: 1 });
  assert.equal(part.joy, 0.5);
  assert.equal(part.sadness, 0.5);
  assert.equal(part.calm, 0);
  assert.ok(Math.abs(sum(part) - 1) < 1e-12);
});

test('applyEmotionGrowth: logistic growth rate·(1-p)·Δt, calm has no growth rate (remainder)', () => {
  // from fully calm: joy rate=0.5, 1 hour → joy=0.5, normalized with calm=1 → joy=1/3, calm=2/3
  const g = applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 0.5 }, 1);
  assert.ok(Math.abs(g.joy - 1 / 3) < 1e-9);
  assert.ok(Math.abs(g.calm - 2 / 3) < 1e-9);
  assert.ok(Math.abs(sum(g) - 1) < 1e-9);
  // rate=0 → unchanged
  assert.deepEqual(applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 0 }, 10), DEFAULT_EMOTIONS());
  // dt=0 / dt<0 → unchanged
  assert.deepEqual(applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 0.9 }, 0), DEFAULT_EMOTIONS());
  assert.deepEqual(applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 0.9 }, -1), DEFAULT_EMOTIONS());
});

test('applyEmotionGrowth: rate clamped 0..1, calm key ignored, growth slows near saturation', () => {
  // rate clamped: joy rate=5 → 1; joy = 1·(1-0)·1 = 1, normalized with calm=1 → 0.5 each
  const c = applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 5 }, 1);
  assert.ok(Math.abs(c.joy - 0.5) < 1e-9);
  assert.ok(Math.abs(c.calm - 0.5) < 1e-9);
  // negative rate → 0 (unchanged)
  assert.deepEqual(applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: -1 }, 1), DEFAULT_EMOTIONS());
  // calm key ignored (calm is the remainder, no growth rate)
  assert.deepEqual(
    applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 0.5, calm: 1 }, 1),
    applyEmotionGrowth(DEFAULT_EMOTIONS(), { joy: 0.5 }, 1),
  );
  // near saturation: joy already 0.8, rate 0.5, 1 hour → 0.8 + 0.5·(1-0.8)·1 = 0.9, normalized with calm=0.2 → 0.9/1.1
  const sat = applyEmotionGrowth({ joy: 0.8, calm: 0.2 }, { joy: 0.5 }, 1);
  assert.ok(Math.abs(sat.joy - 0.9 / 1.1) < 1e-9);
  assert.ok(sat.joy < 0.9 + 1e-9, 'absolute growth slows with saturation');
});

test('topEmotions: descending, integer percent, n limit', () => {
  const top = topEmotions(DEFAULT_EMOTIONS(), 3);
  assert.deepEqual(top, [
    { id: 'calm', name: 'Calm', percent: 100 },
    { id: 'joy', name: 'Joy', percent: 0 },
    { id: 'sadness', name: 'Sadness', percent: 0 },
  ]);
  assert.equal(topEmotions(DEFAULT_EMOTIONS(), 1).length, 1);
  assert.equal(topEmotions(DEFAULT_EMOTIONS(), 8).length, 8);
  assert.deepEqual(topEmotions(null), top);
});

test('topEmotions: custom name overrides display name, id stays the English id', () => {
  const top = topEmotions(DEFAULT_EMOTIONS(), 2, { calm: 'Calm-custom', joy: 'Happy' });
  assert.deepEqual(top, [
    { id: 'calm', name: 'Calm-custom', percent: 100 },
    { id: 'joy', name: 'Happy', percent: 0 },
  ]);
  // ids not overridden fall back to the default name
  const partial = topEmotions(DEFAULT_EMOTIONS(), 1, {});
  assert.deepEqual(partial, [{ id: 'calm', name: 'Calm', percent: 100 }]);
});

test('topEmotions: exclude drops given ids (e.g. calm, only list the emotions that change)', () => {
  const dist = { joy: 0.5, calm: 0.4, anger: 0.1 };
  const top = topEmotions(dist, 3, undefined, ['calm']);
  assert.deepEqual(top, [
    { id: 'joy', name: 'Joy', percent: 50 },
    { id: 'anger', name: 'Anger', percent: 10 },
    { id: 'sadness', name: 'Sadness', percent: 0 },
  ]);
});

test('normalizeEmotions / applyEmotionGrowth: output only contains the 8 EMOTION_IDS keys (extra keys stripped)', () => {
  const n = normalizeEmotions({ joy: 0.5, calm: 0.5, junk: 99 });
  assert.deepEqual(Object.keys(n).sort(), [...EMOTION_IDS].sort());
  assert.equal(n.junk, undefined);
  assert.ok(Math.abs(sum(n) - 1) < 1e-12);
  const g = applyEmotionGrowth({ joy: 0.5, calm: 0.5, extra: 1 }, { joy: 0.1, bogus: 5 }, 1);
  assert.deepEqual(Object.keys(g).sort(), [...EMOTION_IDS].sort());
  assert.equal(g.bogus, undefined);
  assert.equal(g.extra, undefined);
  assert.ok(Math.abs(sum(g) - 1) < 1e-9);
});
