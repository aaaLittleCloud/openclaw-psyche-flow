import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceProbability } from '../src/voice.ts';
import { voiceHint } from '../src/prompts.ts';
import { DEFAULT_EMOTIONS } from '../src/emotions.ts';

test('voiceProbability: fully calm + awake (sleepiness 0) → linear weighting × multiplier floor 50', () => {
  // fully calm: calm=1, rest 0 → score = calm weight 0.5
  const score = 0.5;
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 0), Math.round(score * 50));
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 0), 25, 'fully calm and awake → 25%');
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 100), 50, 'fully calm but sleepiness 100 → 50%');
});

test('voiceProbability: very happy (joy=1) → 40% awake, 80% at sleepiness 100', () => {
  const joy = { calm: 0, joy: 1, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(joy, 0), 40);
  assert.equal(voiceProbability(joy, 100), 80);
});

test('voiceProbability: very sad (sadness=1) → 35% awake, 70% at sleepiness 100', () => {
  const sad = { calm: 0, joy: 0, sadness: 1, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(sad, 0), 35);
  assert.equal(voiceProbability(sad, 100), 70);
});

test('voiceProbability: very angry (anger=1, highest weight) → 50% awake, 100% at sleepiness 100', () => {
  const anger = { calm: 0, joy: 0, sadness: 0, anger: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(anger, 0), 50);
  assert.equal(voiceProbability(anger, 100), 100);
});

test('voiceProbability: sleepiness mapping — higher sleepiness gives higher percent (at most doubled)', () => {
  const mk = (joy) => ({ calm: 1 - joy, joy, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  const e = mk(0.5);
  assert.ok(voiceProbability(e, 0) < voiceProbability(e, 50));
  assert.ok(voiceProbability(e, 50) < voiceProbability(e, 100));
  // sleepiness 100 = 2× sleepiness 0 (mapping 50→100); joy=0.6, calm=0.4 → score=0.68, ×50=34, ×100=68
  const e2 = mk(0.6);
  assert.equal(voiceProbability(e2, 100), voiceProbability(e2, 0) * 2);
});

test('voiceProbability: monotonic — higher joy gives higher percent', () => {
  const mk = (joy) => ({ calm: 1 - joy, joy, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  assert.ok(voiceProbability(mk(0.2), 50) < voiceProbability(mk(0.5), 50));
  assert.ok(voiceProbability(mk(0.5), 50) < voiceProbability(mk(0.9), 50));
});

test('voiceProbability: returns 0..100 integer, no overflow', () => {
  const anger = { calm: 0, joy: 0, sadness: 0, anger: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(anger, 100), 100);
  // all emotions maxed (after normalization each is evenly split), won't exceed 100
  const mixed = { calm: 0, joy: 1, sadness: 1, anger: 1, fear: 1, disgust: 1, surprise: 1, contempt: 1 };
  const p = voiceProbability(mixed, 100);
  assert.ok(Number.isInteger(p) && p >= 0 && p <= 100);
});

test('voiceProbability: invalid input does not throw, returns 0..100 integer', () => {
  const a = voiceProbability(undefined, undefined);
  const b = voiceProbability(null, NaN);
  assert.ok(Number.isInteger(a) && a >= 0 && a <= 100);
  assert.ok(Number.isInteger(b) && b >= 0 && b <= 100);
});

test('voiceHint: gives a deterministic tendency score, not a sampled probability or command, no emotion words', () => {
  assert.match(voiceHint(60), /Voice tendency this turn: 60\/100/);
  assert.match(voiceHint(0), /Voice tendency this turn: 0\/100/);
  assert.match(voiceHint(100), /Voice tendency this turn: 100\/100/);
  assert.match(voiceHint(NaN), /Voice tendency this turn: 0\/100/, 'invalid input falls back to 0');
  assert.match(voiceHint(33.6), /Voice tendency this turn: 34\/100/, 'rounded');
  for (const w of ['happy', 'sad', 'angry', 'fear', 'joy', 'please']) {
    assert.doesNotMatch(voiceHint(50), new RegExp(w));
  }
});

test('voiceHint: length expectation is fuller when rested, briefer when tired, none in between', () => {
  const rested = voiceHint(60, 10);
  const mid = voiceHint(60, 50);
  const tired = voiceHint(60, 90);
  assert.match(rested, /fuller, longer voice message/);
  assert.match(tired, /keep any voice message short and brief/);
  assert.doesNotMatch(mid, /fuller|short and brief/, 'middle band adds no length guidance');
  assert.match(rested, /Voice tendency this turn: 60\/100/, 'score line always present');
  assert.match(tired, /Voice tendency this turn: 60\/100/);
});
