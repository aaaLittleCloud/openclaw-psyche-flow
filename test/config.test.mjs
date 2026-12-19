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

test('resolveForAgent: Big Five override changes core config', () => {
  const g = resolveConfig({ personality: 'balanced' });
  const eff = resolveForAgent(g, { personality: 'reactive' });
  assert.ok(eff.core.personality.neuroticism > g.core.personality.neuroticism);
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
