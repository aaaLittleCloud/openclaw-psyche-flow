import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('manifest: identity and package metadata agree, no stale description', () => {
  assert.equal(manifest.id, 'psyche-flow');
  assert.equal(manifest.name, 'PsycheFlow');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.match(pkg.description, /a daily schedule/);
  assert.doesNotMatch(pkg.description, /classified schedule/);
  assert.doesNotMatch(manifest.description, /classified schedule/);
});

test('manifest: tool contract lists exactly the eight registered tools', () => {
  const expected = [
    'psyche_config_query', 'psyche_config_set', 'psyche_event_query', 'psyche_event_set',
    'psyche_feel', 'psyche_schedule_query', 'psyche_schedule_set', 'psyche_state_reset',
  ];
  assert.deepEqual([...manifest.contracts.tools].sort(), expected.sort());
});

test('manifest: scheduleItems schema has no schedule type field', () => {
  const item = manifest.configSchema.properties.scheduleItems.items;
  assert.equal(item.additionalProperties, false);
  assert.deepEqual(Object.keys(item.properties).sort(),
    ['date', 'end', 'id', 'note', 'start', 'title', 'weekday'].sort());
  assert.ok(!item.required.includes('type'), 'type must not be required: the schedule type system was removed');
  for (const field of ['title', 'start', 'end']) {
    assert.ok(item.required.includes(field), `${field} must remain required`);
  }
});

test('manifest: removed config fields are absent everywhere', () => {
  const raw = JSON.stringify(manifest);
  for (const gone of ['scheduleDrift', 'allowSharedSchedule', 'allowTemplateWrites', 'TYPE_LABELS',
    'updateEnabled', 'debounceMinutes', 'timeoutMs', 'minConfidence', 'minTurns']) {
    assert.ok(!raw.includes(gone), `manifest must not mention removed field ${gone}`);
  }
  assert.deepEqual(Object.keys(manifest.configSchema.properties.sleepinessCfg.properties), ['drainPerReplyChar']);
  assert.deepEqual(Object.keys(manifest.configSchema.properties.emotions.properties), ['categories']);
  const catProps = manifest.configSchema.properties.emotions.properties.categories.items.properties;
  assert.deepEqual(Object.keys(catProps), ['id', 'halfLifeHours'], 'emotion display name is not configurable');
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
