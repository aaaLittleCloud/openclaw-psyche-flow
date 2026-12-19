import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'openclaw.plugin.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

test('manifest declares the nine model tools', () => {
  assert.deepEqual(manifest.contracts.tools, [
    'psyche_schedule_set',
    'psyche_schedule_query',
    'psyche_event_set',
    'psyche_event_query',
    'psyche_config_set',
    'psyche_config_query',
    'psyche_state_reset',
    'psyche_feel',
    'psyche_relation',
  ]);
});

test('config schema uses the current model fields only', () => {
  const props = manifest.configSchema.properties;
  for (const key of ['personality', 'dynamics', 'affect', 'sleep', 'friction']) {
    assert.ok(props[key], `missing ${key}`);
  }
  // Big Five profiles, not the four humours.
  const profile = props.personality.oneOf[0];
  assert.deepEqual(profile.enum, ['balanced', 'resilient', 'reactive', 'steady', 'sensitive']);
  assert.equal(profile.default, 'balanced');
  assert.ok(props.personality.oneOf[1].$ref, 'personality also accepts a Big Five vector');
  for (const gone of ['persona', 'affectCfg', 'sleepinessCfg', 'irritationCfg', 'emotions', 'disgustCfg']) {
    assert.equal(props[gone], undefined, `${gone} must be removed`);
  }
  for (const field of ['tauWake', 'tauSleep', 'circadianAmplitude', 'alertPeakHour', 'fatigueRates']) {
    assert.ok(props.sleep.properties[field], `sleep.${field} missing`);
  }
  assert.ok(props.friction.properties.halfLifeHours);
  assert.ok(props.affect.properties.driftPerHour);
  assert.ok(props.affect.properties.driftGain);
});

test('emotion keys are the Plutchik eight in both dynamics and emotionDelta', () => {
  const ids = ['joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation'];
  assert.deepEqual(Object.keys(manifest.configSchema.properties.dynamics.properties), ids);
  const emotionDelta = manifest.configSchema.properties.randomEvents.items.properties.emotionDelta;
  assert.deepEqual(Object.keys(emotionDelta.properties), ids);
  assert.equal(emotionDelta.maxProperties, 3);
});

test('cron schema describes the standard field order', () => {
  const cron = manifest.configSchema.properties.randomEvents.items.properties.cron.description;
  assert.match(cron, /minute hour day-of-month month day-of-week/);
});

test('no retired emotion ids survive in the manifest', () => {
  const text = readFileSync(resolve(root, 'openclaw.plugin.json'), 'utf8');
  for (const gone of ['calm', 'contempt', 'emotionGrowth', 'target:']) {
    assert.equal(text.includes(gone), false, `stale term ${gone}`);
  }
});

test('package version and manifest identity are aligned', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.id, 'psyche-flow');
  assert.ok(pkg.files.includes('openclaw.plugin.json'));
  assert.ok(pkg.files.includes('README.md'));
  assert.ok(pkg.files.includes('README.zh-CN.md'));
});
