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

test('manifest: tool contract lists exactly the seven registered tools', () => {
  const expected = [
    'psyche_config_query', 'psyche_config_set', 'psyche_event_query', 'psyche_event_set',
    'psyche_schedule_query', 'psyche_schedule_set', 'psyche_state_reset',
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
  for (const gone of ['scheduleDrift', 'allowSharedSchedule', 'allowTemplateWrites', 'TYPE_LABELS']) {
    assert.ok(!raw.includes(gone), `manifest must not mention removed field ${gone}`);
  }
  assert.deepEqual(Object.keys(manifest.configSchema.properties.sleepinessCfg.properties), ['drainPerReplyChar']);
});

test('manifest: random events keep cooldown and one-day duration cap', () => {
  const props = manifest.configSchema.properties.randomEvents.items.properties;
  assert.ok('cooldownDays' in props);
  assert.ok('durationMinutes' in props);
  assert.equal(props.durationMinutes.maximum, 1440);
});
