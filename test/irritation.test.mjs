import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_IRRITATION_CFG, sanitizeIrritationCfg, decayIrritation,
  pointsFor, addIrritation,
} from '../src/model/irritation.ts';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('config defaults and clamp', () => {
  const c = sanitizeIrritationCfg({ mediaPerItem: 99, halfLifeHours: 0 });
  assert.equal(c.mediaPerItem, 20);
  assert.equal(c.halfLifeHours, 0.1);
  assert.equal(c.textPerChar, DEFAULT_IRRITATION_CFG.textPerChar);
});

test('accrual saturates, never overshoots 100, semigroup-safe', () => {
  const cfg = sanitizeIrritationCfg({});
  const counts = { textLength: 1000, voiceChars: 0, stickerCount: 0, mediaCount: 0 };
  const full = addIrritation(0, counts, cfg);
  const split1 = addIrritation(0, { ...counts, textLength: 500 }, cfg);
  const split = addIrritation(split1, { ...counts, textLength: 500 }, cfg);
  close(full, split, 1e-9);
  assert.ok(full < 100);
  assert.equal(addIrritation(95, { textLength: 100000 }, cfg), 100);
});

test('irritation points use the irritation rates (text 0.05/char)', () => {
  const cfg = sanitizeIrritationCfg({});
  close(pointsFor({ textLength: 100, stickerCount: 2, mediaCount: 1 }, cfg), 100 * 0.05 + 2 * 0.02 + 1 * 1);
});

test('decay is exponential and semigroup-safe', () => {
  const cfg = sanitizeIrritationCfg({ halfLifeHours: 4.5 });
  const full = decayIrritation(80, cfg, 2);
  const split = decayIrritation(decayIrritation(80, cfg, 0.5), cfg, 1.5);
  close(full, split, 1e-9);
  assert.ok(full < 80);
  close(decayIrritation(80, cfg, 0), 80);
});
