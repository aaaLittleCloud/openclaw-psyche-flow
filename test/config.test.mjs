import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig, resolveForAgent, INJECTION_LIMITS, MAX_WHITELIST, parseInjectionMode } from '../src/config.ts';
import { validateConfigPatch } from '../src/config-patch.ts';
import { EMOTION_IDS } from '../src/core/index.ts';

test('resolveConfig defaults are complete and sane', () => {
  const c = resolveConfig({});
  assert.equal(c.injectionMode, 'standard');
  assert.deepEqual(c.whitelist, []);
  assert.ok(c.timezone);
  assert.ok(c.core);
  assert.ok(c.core.sleep);
  assert.ok(c.core.friction);
  assert.equal(EMOTION_IDS.length, Object.keys(c.core.dynamics).length);
});

test('whitelist: dedup, trim, cap', () => {
  const c = resolveConfig({ whitelist: [' a ', 'a', 'b', '', ...Array.from({ length: 20 }, (_, i) => `x${i}`)] });
  assert.equal(c.whitelist[0], 'a');
  assert.equal(c.whitelist.length, MAX_WHITELIST);
  assert.equal(new Set(c.whitelist).size, c.whitelist.length);
});

test('parseInjectionMode falls back to standard', () => {
  assert.equal(parseInjectionMode('lean'), 'lean');
  assert.equal(parseInjectionMode('bogus'), 'standard');
  assert.ok(INJECTION_LIMITS.max > INJECTION_LIMITS.standard);
});

test('config clamps numeric fields', () => {
  const c = resolveConfig({ refreshMinutes: 999, initialSleepiness: -5, injectionMode: 'max' });
  assert.equal(c.refreshMinutes, 60);
  assert.equal(c.initialSleepiness, 0);
  assert.equal(c.injectionMode, 'max');
});

test('resolveForAgent: agent overrides win; global-only fields stay global', () => {
  const g = resolveConfig({ timezone: 'UTC', whitelist: ['main'], injectionMode: 'lean' });
  const eff = resolveForAgent(g, { timezone: 'Asia/Shanghai', voiceOutput: true, injectionMode: 'max' });
  assert.equal(eff.timezone, 'Asia/Shanghai');
  assert.equal(eff.voiceOutput, true);
  assert.equal(eff.injectionMode, 'lean', 'injectionMode is global-only');
  assert.deepEqual(eff.whitelist, ['main']);
});

test('resolveForAgent: Big Five override re-derives dynamics and affect', () => {
  const g = resolveConfig({ personality: 'balanced' });
  const eff = resolveForAgent(g, { personality: 'reactive' });
  assert.ok(eff.core.personality.neuroticism > g.core.personality.neuroticism);
  // Regression: the old implementation spread global.core into the patch, so the
  // derived fields stayed at balanced values even though the vector changed.
  assert.notEqual(eff.core.affect.gain, g.core.affect.gain, 'personality must move affect.gain');
  assert.notEqual(eff.core.friction.halfLifeHours, g.core.friction.halfLifeHours, 'personality must move friction half-life');
  const emo = 'fear';
  assert.notEqual(eff.core.dynamics[emo].baseline, g.core.dynamics[emo].baseline, 'personality must move emotion baselines');
});

test('personality short aliases O/C/E/A/N resolve and full vectors pass through', () => {
  const short = resolveConfig({ personality: { O: 0.1, C: 0.2, E: 0.3, A: 0.4, N: 0.5 } });
  const full = resolveConfig({ personality: { openness: 0.1, conscientiousness: 0.2, extraversion: 0.3, agreeableness: 0.4, neuroticism: 0.5 } });
  assert.deepEqual(short.core.personality, full.core.personality);
  assert.equal(short.core.personality.neuroticism, 0.5);
});

test('config patch rejects an incomplete Big-Five vector with a named error', () => {
  const r = validateConfigPatch({ personality: { O: 0.1, C: 0.2 } });
  assert.match(r.error ?? '', /missing:.*extraversion/);
});

test('validateConfigPatch keeps new fields, reports ignored keys and rejects direct state writes', () => {
  const r = validateConfigPatch({ personality: 'reactive', dynamics: { joy: { halfLifeHours: 9 } }, bogus: 1 });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.ignored, ['bogus']);
  assert.equal(r.filtered.dynamics.joy.halfLifeHours, 9);
  assert.match(validateConfigPatch({ personality: 'bogus' }).error ?? '', /profile|vector/);
  assert.match(validateConfigPatch('nope').error ?? '', /object/);
  // Direct state writes are gone: not in the whitelist, so ignored.
  const direct = validateConfigPatch({ sleepiness: 50 });
  assert.ok(direct.filtered.sleepiness === undefined, 'no direct state write field');
});

test('randomEvents default set is sanitized and usable', () => {
  const c = resolveConfig({});
  assert.ok(c.randomEvents.length >= 3);
  for (const e of c.randomEvents) assert.ok(e.id && e.cron && typeof e.probability === 'number');
});
