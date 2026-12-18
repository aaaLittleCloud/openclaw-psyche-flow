import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMOTION_IDS, OPPOSITES, EMOTION_NAMES, DEFAULT_DYNAMICS,
  neutralLogits, sanitizeLogits, sanitizeDynamics, sharesOf,
  decayLogits, applyMoodDeltas, dampedDelta, rankEmotions,
} from '../src/model/emotions.ts';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('eight Plutchik emotions, four symmetric opposite pairs, fixed names', () => {
  assert.equal(EMOTION_IDS.length, 8);
  for (const id of EMOTION_IDS) {
    assert.equal(OPPOSITES[OPPOSITES[id]], id, `${id} opposite is symmetric`);
    assert.ok(EMOTION_NAMES[id]);
    assert.ok(DEFAULT_DYNAMICS[id]);
  }
});

test('neutral logits give a uniform distribution summing to 1', () => {
  const shares = sharesOf(neutralLogits());
  for (const id of EMOTION_IDS) close(shares[id], 1 / 8);
  close(Object.values(shares).reduce((a, b) => a + b, 0), 1);
});

test('sanitize logits: finite clamp, missing → neutral, no NaN', () => {
  const l = sanitizeLogits({ joy: 2, sadness: NaN, fear: 1e9 });
  assert.equal(l.joy, 2);
  assert.equal(l.sadness, Math.log(1 / 8));
  assert.equal(l.fear, 20);
  for (const id of EMOTION_IDS) assert.ok(Number.isFinite(l[id]));
});

test('sanitizeDynamics normalizes baselines to sum 1', () => {
  const d = sanitizeDynamics({ joy: { baseline: 0.5, halfLifeHours: 2 } });
  const total = EMOTION_IDS.reduce((s, id) => s + d[id].baseline, 0);
  close(total, 1);
  assert.equal(d.joy.halfLifeHours, 2);
});

test('dampedDelta: odd, ±1 keeps full strength, monotone', () => {
  close(dampedDelta(1), 1);
  close(dampedDelta(-1), -1);
  close(dampedDelta(0), 0);
  close(dampedDelta(0.5), -dampedDelta(-0.5));
  assert.ok(Math.abs(dampedDelta(0.2)) > Math.abs(0.2), 'middle range amplified');
  assert.ok(Math.abs(dampedDelta(0.9)) < 1);
});

test('applyMoodDeltas: a rise automatically eases its opposite', () => {
  const base = neutralLogits();
  const { logits, applied, ignored } = applyMoodDeltas(base, { joy: 0.5 }, 3);
  assert.equal(applied, 1);
  assert.equal(ignored, 0);
  assert.ok(logits.joy > base.joy, 'joy rose');
  assert.ok(logits.sadness < base.sadness, 'sadness eased automatically');
  // Unrelated emotions unchanged.
  close(logits.fear, base.fear);
  close(logits.trust, base.trust);
});

test('applyMoodDeltas: cap at 3 by |delta|, never mutates input', () => {
  const base = neutralLogits();
  const before = JSON.stringify(base);
  const r = applyMoodDeltas(base, { joy: 0.2, fear: 0.4, trust: 0.3, anger: 0.1 }, 3);
  assert.equal(r.applied, 3);
  assert.equal(r.ignored, 1);
  assert.equal(JSON.stringify(base), before, 'input untouched');
});

test('decayLogits relaxes toward baseline and is semigroup-safe', () => {
  const dyn = sanitizeDynamics(undefined);
  const start = applyMoodDeltas(neutralLogits(), { joy: 0.8 }, 3).logits;
  const full = decayLogits(start, dyn, 2);
  const split = decayLogits(decayLogits(start, dyn, 0.5), dyn, 1.5);
  for (const id of EMOTION_IDS) close(full[id], split[id], 1e-9);
  // Long decay tends to baseline logit.
  const long = decayLogits(start, dyn, 1000);
  close(long.joy, Math.log(dyn.joy.baseline), 1e-6);
});

test('rankEmotions sorts by share descending', () => {
  const l = applyMoodDeltas(neutralLogits(), { joy: 0.9 }, 3).logits;
  const top = rankEmotions(l, 3);
  assert.equal(top[0].id, 'joy');
  for (let i = 1; i < top.length; i++) assert.ok(top[i - 1].share >= top[i].share);
});
