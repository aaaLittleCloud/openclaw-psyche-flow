import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('manifest: identity and package metadata agree', () => {
  assert.equal(manifest.id, 'psyche-flow');
  assert.equal(manifest.name, 'PsycheFlow');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.match(pkg.description, /a daily schedule/);
});

test('manifest: tool contract lists exactly the eight registered tools', () => {
  const expected = [
    'psyche_config_query', 'psyche_config_set', 'psyche_event_query', 'psyche_event_set',
    'psyche_feel', 'psyche_schedule_query', 'psyche_schedule_set', 'psyche_state_reset',
  ];
  assert.deepEqual([...manifest.contracts.tools].sort(), expected.sort());
});

test('manifest: scheduleItems schema fields', () => {
  const item = manifest.configSchema.properties.scheduleItems.items;
  assert.equal(item.additionalProperties, false);
  assert.deepEqual(Object.keys(item.properties).sort(),
    ['date', 'end', 'id', 'note', 'sleepinessRate', 'start', 'stickerGain', 'title', 'voiceGain', 'weekday'].sort());
  assert.ok(!item.required.includes('type'), 'type is not a schedule field');
  for (const field of ['title', 'start', 'end', 'sleepinessRate']) {
    assert.ok(item.required.includes(field), `${field} must be required`);
  }
});

test('manifest: config schema exposes only the current fields', () => {
  assert.deepEqual(Object.keys(manifest.configSchema.properties.sleepinessCfg.properties), [
    'drainPerReplyChar', 'voiceDrainPerChar', 'stickerDrainPerItem', 'mediaDrainPerItem',
  ]);
  assert.deepEqual(Object.keys(manifest.configSchema.properties.disgustCfg.properties), [
    'textPerChar', 'voicePerChar', 'stickerPerItem', 'mediaPerItem',
  ]);
  assert.deepEqual(Object.keys(manifest.configSchema.properties.emotions.properties), ['categories']);
  const catProps = manifest.configSchema.properties.emotions.properties.categories.items.properties;
  assert.deepEqual(Object.keys(catProps), ['id', 'halfLifeHours'], 'emotion display name is not configurable');
  assert.equal('budgetChars' in manifest.configSchema.properties, false, 'numeric budget removed');
  assert.deepEqual(manifest.configSchema.properties.injectionMode.enum, ['lean', 'standard', 'max']);
  assert.equal(manifest.configSchema.properties.injectionMode.default, 'standard');
});

test('manifest: random events keep cooldown, one-day duration cap and one-shot deltas', () => {
  const props = manifest.configSchema.properties.randomEvents.items.properties;
  assert.ok('cooldownDays' in props);
  assert.ok('durationMinutes' in props);
  assert.equal(props.durationMinutes.maximum, 1440);
  assert.ok('emotionDelta' in props && 'sleepinessDelta' in props);
  assert.equal(props.sleepinessDelta.minimum, -100);
  assert.equal(props.sleepinessDelta.maximum, 100);
});
