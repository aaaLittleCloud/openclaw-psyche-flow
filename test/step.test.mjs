import test from 'node:test';
import assert from 'node:assert/strict';
import { step, initialCore, sanitizeCore } from '../src/model/step.ts';
import { neutralLogits, EMOTION_IDS, sharesOf } from '../src/model/emotions.ts';
import { sanitizeSleepinessCfg } from '../src/model/sleepiness.ts';
import { sanitizeIrritationCfg } from '../src/model/irritation.ts';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const CFG = () => ({
  dynamics: undefined,
  sleepinessCfg: sanitizeSleepinessCfg({ baselinePressureRate: 0.1, circadianAmplitude: 0 }),
  irritationCfg: sanitizeIrritationCfg({}),
  slotRate: null,
  localHour: 12,
});

test('initialCore: neutral emotions, zero pressure, consistent clocks', () => {
  const c = initialCore(undefined, 10);
  assert.equal(c.S, 10);
  assert.equal(c.irritation, 0);
  const shares = sharesOf(c.logits);
  for (const id of EMOTION_IDS) close(shares[id], 1 / 8);
});

test('step with no inputs at the same instant is a no-op', () => {
  const c = initialCore(undefined, 20);
  const r = step(c, c.updatedAt, CFG());
  close(r.state.S, c.S);
  close(r.state.irritation, c.irritation);
  for (const id of EMOTION_IDS) close(r.state.logits[id], c.logits[id]);
});

test('step advances homeostatic pressure over time even with no slot', () => {
  const c = initialCore(undefined, 20);
  const cfg = CFG();
  const r = step(c, c.updatedAt + 3600e3, cfg);
  assert.ok(r.state.S > c.S, 'S rose while awake (baseline pressure)');
});

test('step folds output fatigue into S and friction into irritation', () => {
  const c = initialCore(undefined, 0);
  const r = step(c, c.updatedAt, CFG(), {
    outputs: { textLength: 100, voiceChars: 0, stickerCount: 0, mediaCount: 0 },
  });
  close(r.state.S, 100 * 0.02);
  close(r.state.irritation, 100 * (1 - Math.exp(-(100 * 0.05) / 100)));
});

test('step folds mood deltas with opposite pairing', () => {
  const c = initialCore(undefined, 0);
  const before = c.logits;
  const r = step(c, c.updatedAt, CFG(), { mood: { joy: 0.5 } });
  assert.ok(r.state.logits.joy > before.joy);
  assert.ok(r.state.logits.sadness < before.sadness);
  assert.equal(r.applied, 1);
});

test('step event deltas apply to S, not the displayed value', () => {
  const c = initialCore(undefined, 50);
  const r = step(c, c.updatedAt, CFG(), { sleepinessDelta: -20 });
  close(r.state.S, 30);
});

test('step is semigroup-safe across a split interval', () => {
  const c = initialCore(undefined, 30);
  const cfg = CFG();
  const t0 = c.updatedAt;
  const full = step(c, t0 + 7200e3, cfg);
  const half = step(c, t0 + 3600e3, cfg);
  const split = step(half.state, t0 + 7200e3, cfg);
  close(full.state.S, split.state.S, 1e-9);
  for (const id of EMOTION_IDS) close(full.state.logits[id], split.state.logits[id], 1e-9);
});

test('step never mutates input and clocks are monotonic', () => {
  const c = initialCore(undefined, 10);
  const snapshot = JSON.stringify(c);
  step(c, c.updatedAt - 100000, CFG());
  assert.equal(JSON.stringify(c), snapshot, 'input untouched');
  const r = step(c, c.updatedAt - 100000, CFG());
  assert.equal(r.state.updatedAt, c.updatedAt, 'clock did not regress');
});

test('sanitizeCore tolerates unknown-shaped garbage', () => {
  const c = sanitizeCore({ S: 'bad', irritation: 5, logits: {} });
  assert.equal(c.S, 0);
  assert.equal(c.irritation, 5);
  for (const id of EMOTION_IDS) assert.ok(Number.isFinite(c.logits[id]));
});

test('step absolute targets win over time drift (direct config writes)', () => {
  const c = initialCore(undefined, 10);
  const cfg = CFG();
  c.irritation = 80;
  const r = step(c, c.updatedAt + 3600e3, cfg, { setS: 42, setIrritation: 12 });
  assert.equal(r.state.S, 42);
  assert.equal(r.state.irritation, 12);
});
