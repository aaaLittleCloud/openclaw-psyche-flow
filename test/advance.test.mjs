import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advanceAgentState } from '../src/advance.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultAgentState } from '../src/state.ts';
import { normalizeEmotions } from '../src/emotions.ts';

const TZ = 'Asia/Shanghai';
const TUE_1803 = Date.UTC(2026, 11, 1, 10, 3, 28); // 2026-12-01 18:03 CST, Tuesday
const cfg = resolveConfig({ timezone: TZ });

function baseState() {
  const s = defaultAgentState('adv');
  s.updatedAt = TUE_1803 - 3600e3; // 1 hour ago
  s.sleepinessAt = TUE_1803 - 3600e3;
  return s;
}

test('advanceAgentState: emotions decay by half-life + model growth rate logistic growth (calm=remainder)', () => {
  const s = baseState();
  s.emotionGrowth = { joy: 0.5 };
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.equal(out.updatedAt, TUE_1803);
  assert.equal(out.sleepinessAt, TUE_1803);
  // joy grows from 0 by rate·(1-p)·Δt to 0.5, then normalized with calm=1 → joy=1/3, calm=2/3
  assert.ok(Math.abs(out.emotions.joy - 1 / 3) < 1e-9);
  assert.ok(Math.abs(out.emotions.calm - 2 / 3) < 1e-9);
  assert.ok(Math.abs(Object.values(out.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-6);
});

test('advanceAgentState: with no growth rate, emotions decay over time (calm=remainder)', () => {
  const s = baseState();
  s.emotions = normalizeEmotions({ joy: 0.6, sadness: 0, anger: 0, calm: 0.2, fear: 0, disgust: 0, surprise: 0.1, contempt: 0.1 });
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.ok(out.emotions.joy < s.emotions.joy, 'joy should decay over time');
  assert.ok(out.emotions.surprise < s.emotions.surprise, 'surprise (shorter half-life) decays faster');
  assert.ok(Math.abs(Object.values(out.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-6);
});

test('advanceAgentState: model-defined sleepinessRate integrates linearly (no schedule type table)', () => {
  const cfg = resolveConfig({ timezone: TZ });
  const HOUR = 3600_000;
  // rate 0 → no drift regardless of the clock window
  const s = baseState();
  s.sleepiness = 25;
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.equal(out.sleepiness, 25, 'rate 0 holds steady');
  // -10/h over 2 hours → -20
  const start = Date.UTC(2026, 11, 1, 15, 0, 0);
  const n = defaultAgentState('adv-night');
  n.updatedAt = start;
  n.sleepinessAt = start;
  n.sleepiness = 25;
  n.sleepinessRate = -10;
  const outNight = advanceAgentState(n, cfg, start + 2 * HOUR);
  assert.ok(Math.abs(outNight.sleepiness - 5) < 1e-9, 'model rate recovers sleepiness');
  // rate is preserved across the advance (it holds until the next emotion update)
  assert.equal(outNight.sleepinessRate, -10);
});

test('advanceAgentState: dice roll uses agent-level randomEvents (records text+duration only, no numeric changes)', () => {
  const s = baseState();
  s.randomEvents = [
    { id: 'custom', name: 'Custom', text: 'Custom event', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: '' },
  ];
  s.randomEventsEnabled = true;
  // fires every minute (probability=1), hits at 18:03
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.equal(out.activeEffects.length, 1, 'the custom agent-level event should fire and record its effect');
  assert.equal(out.activeEffects[0].name, 'Custom');
  assert.equal(out.emotions.calm, 1, 'events no longer change emotion values (the model judges at the next update)');
  assert.equal(out.sleepiness, 0, 'events no longer change sleepiness');
});

test('advanceAgentState: no dice roll when randomEventsEnabled=false', () => {
  const s = baseState();
  s.randomEvents = [
    { id: 'x', name: 'x', text: 'x', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, exclusiveGroup: '' },
  ];
  s.randomEventsEnabled = false;
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.equal(out.activeEffects.length, 0);
});

test('defaultAgentState: initial sleepiness=initialSleepiness, initial emotions fully calm, emotionGrowth={}', () => {
  const c = resolveConfig({ initialSleepiness: 30, emotions: { categories: [{ id: 'joy', halfLifeHours: 2 }] } });
  const s = defaultAgentState('x', c);
  assert.equal(s.sleepiness, 30);
  assert.equal(s.emotions.calm, 1, 'initial emotions should be fully calm');
  assert.equal(s.emotions.joy, 0, 'non-calm emotions start at 0');
  assert.deepEqual(s.emotionGrowth, {}, 'emotion growth rates start empty');
  assert.ok(Math.abs(Object.values(s.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-9);
});
