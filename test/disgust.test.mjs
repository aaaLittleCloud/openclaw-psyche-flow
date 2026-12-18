import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISGUST_CFG, sanitizeDisgustCfg, drainDisgustForTurn,
} from '../src/disgust.ts';

const near = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const calm1 = () => ({ joy: 0, sadness: 0, anger: 0, calm: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
const counts = (o = {}) => ({
  textLength: o.textLength ?? 0,
  voiceChars: o.voiceChars ?? 0,
  stickerCount: o.stickerCount ?? 0,
  mediaCount: o.mediaCount ?? 0,
});

test('sanitizeDisgustCfg: defaults, clamping and partial patches', () => {
  assert.deepEqual(sanitizeDisgustCfg(null), { ...DEFAULT_DISGUST_CFG });
  assert.deepEqual(sanitizeDisgustCfg({ textPerChar: 9, voicePerChar: -1, stickerPerItem: 99, mediaPerItem: -2 }), {
    textPerChar: 1, voicePerChar: 0, stickerPerItem: 20, mediaPerItem: 0,
  });
  assert.deepEqual(sanitizeDisgustCfg({ voicePerChar: 0.1 }), {
    ...DEFAULT_DISGUST_CFG, voicePerChar: 0.1,
  });
});

test('drainDisgustForTurn: exact saturation calm·exp(−A/S) from display-point rates', () => {
  const r = drainDisgustForTurn({ emotions: calm1() }, DEFAULT_DISGUST_CFG, counts({ textLength: 100 }));
  // 100 chars × 0.05 points = 5 points → A = 0.05; S = calm 1 + disgust 0 = 1.
  near(r.calm, Math.exp(-0.05));
  near(r.disgust, 1 - Math.exp(-0.05));
  near(Object.values(r).reduce((a, b) => a + b, 0), 1);
});

test('drainDisgustForTurn: voice is billed by voice chars, never also as typed text', () => {
  const voice = drainDisgustForTurn({ emotions: calm1() }, DEFAULT_DISGUST_CFG, counts({ voiceChars: 100 }));
  near(voice.disgust, 1 - Math.exp(-0.05));
  const both = drainDisgustForTurn({ emotions: calm1() }, DEFAULT_DISGUST_CFG, counts({ textLength: 100, voiceChars: 100 }));
  near(both.disgust, 1 - Math.exp(-0.1));
});

test('drainDisgustForTurn: sticker and media rates accrue per item', () => {
  const r = drainDisgustForTurn({ emotions: calm1() }, DEFAULT_DISGUST_CFG, counts({ stickerCount: 2, mediaCount: 1 }));
  // 2×0.02 + 1×1 = 1.04 points → A = 0.0104.
  near(r.disgust, 1 - Math.exp(-0.0104));
  assert.equal(DEFAULT_DISGUST_CFG.stickerPerItem, 0.02);
  assert.equal(DEFAULT_DISGUST_CFG.mediaPerItem, 1);
});

test('drainDisgustForTurn: disgust saturates toward S, never reaches it; other emotions untouched', () => {
  const r = drainDisgustForTurn({ emotions: calm1() }, DEFAULT_DISGUST_CFG, counts({ textLength: 12000 }));
  // S = 1; A = 6 → disgust = 1 − e⁻⁶. Linear billing would have hit 1 long ago.
  near(r.disgust, 1 - Math.exp(-6));
  assert.ok(r.disgust < 1, 'never reaches the full share');
  assert.ok(r.calm > 0, 'calm approaches zero but stays positive');
  const huge = drainDisgustForTurn({ emotions: calm1() }, DEFAULT_DISGUST_CFG, counts({ textLength: 120000 }));
  assert.ok(huge.disgust <= 1 && huge.calm >= 0, 'even an enormous reply cannot overshoot');
  assert.ok(Math.abs(huge.calm + huge.disgust - 1) < 1e-12, 'S is conserved even at the float limit');
});

test('drainDisgustForTurn: only calm funds disgust; the other six shares are unchanged', () => {
  const start = { ...calm1(), joy: 0.4, calm: 0.6 };
  const r = drainDisgustForTurn({ emotions: start }, DEFAULT_DISGUST_CFG, counts({ textLength: 100 }));
  near(r.joy, 0.4);
  for (const id of ['sadness', 'anger', 'fear', 'surprise', 'contempt']) near(r[id], 0);
  near(r.calm, 0.6 * Math.exp(-0.05 / 0.6));
  near(r.disgust, 0.6 - r.calm);
  assert.ok(Math.abs(r.calm + r.disgust - 0.6) < 1e-12, 'S = calm + disgust is conserved');
});

test('drainDisgustForTurn: multi-turn accumulation equals one turn with the same total (semigroup)', () => {
  const cfg = DEFAULT_DISGUST_CFG;
  const two = drainDisgustForTurn(
    { emotions: drainDisgustForTurn({ emotions: calm1() }, cfg, counts({ textLength: 100 })) },
    cfg, counts({ textLength: 100 }),
  );
  const one = drainDisgustForTurn({ emotions: calm1() }, cfg, counts({ textLength: 200 }));
  near(two.disgust, one.disgust);
  near(two.calm, one.calm);
  near(one.disgust, 1 - Math.exp(-0.1));
});

test('drainDisgustForTurn: no mutation, zero rates and non-finite counts are safe', () => {
  const state = { emotions: { ...calm1(), disgust: 0.2, joy: 0.2, calm: 0.6 } };
  const before = JSON.stringify(state.emotions);
  const zero = drainDisgustForTurn(state, { textPerChar: 0, voicePerChar: 0, stickerPerItem: 0, mediaPerItem: 0 }, counts());
  near(zero.disgust, 0.2);
  const bad = drainDisgustForTurn(state, DEFAULT_DISGUST_CFG, {
    textLength: Number.NaN, voiceChars: -5, stickerCount: Infinity, mediaCount: 0,
  });
  near(bad.disgust, 0.2);
  assert.equal(JSON.stringify(state.emotions), before, 'input state is never mutated');
});
