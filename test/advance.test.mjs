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

test('advanceAgentState: inside a schedule slot emotions approach their targets, outside they decay', () => {
  const slotCfg = resolveConfig({
    timezone: TZ,
    scheduleItems: [{
      id: 'work', title: 'Work', weekday: 2, start: '18:00', end: '19:00', note: '',
      emotionTargets: { joy: 0.5 }, tauHours: 1,
    }],
  });
  const s = baseState();
  const out = advanceAgentState(s, slotCfg, TUE_1803);
  assert.equal(out.updatedAt, TUE_1803);
  assert.equal(out.sleepinessAt, TUE_1803);
  // joy approaches 0.5 from 0 over 1h with tau=1 → 0.5·(1−e^-1) ≈ 0.316
  assert.ok(out.emotions.joy > 0.3 && out.emotions.joy < 0.5, 'joy should move toward 0.5');
  assert.ok(Math.abs(Object.values(out.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-6);
  // Outside any slot, non-targeted emotions decay by half-life (covered by the next test).
});

test('advanceAgentState: inside a slot, targeted emotion approaches target while untargeted still decays', () => {
  const slotCfg = resolveConfig({
    timezone: TZ,
    scheduleItems: [{
      id: 'work', title: 'Work', weekday: 2, start: '18:00', end: '19:00', note: '',
      emotionTargets: { joy: 0.6 }, tauHours: 1,
    }],
  });
  const s = baseState();
  s.emotions = normalizeEmotions({ joy: 0.1, sadness: 0.5, calm: 0.4 });
  const out = advanceAgentState(s, slotCfg, TUE_1803);
  // joy: targeted, 0.1 → toward 0.6 over 1h with tau=1 → 0.1+(0.6-0.1)(1-e^-1) ≈ 0.416
  assert.ok(out.emotions.joy > 0.35 && out.emotions.joy < 0.6, 'targeted joy moves toward target');
  // sadness: untargeted, half-life 8h over 1h → 0.5·2^(-1/8) ≈ 0.458, must decay not freeze at 0.5
  assert.ok(out.emotions.sadness < 0.5, 'untargeted sadness must keep decaying inside the slot');
  assert.ok(out.emotions.sadness > 0.35, 'sadness decays by its own half-life, not to zero');
  assert.ok(Math.abs(Object.values(out.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-6);
});

test('advanceAgentState: without a schedule target, emotions decay over time (calm=remainder)', () => {
  const s = baseState();
  s.emotions = normalizeEmotions({ joy: 0.6, sadness: 0, anger: 0, calm: 0.2, fear: 0, disgust: 0, surprise: 0.1, contempt: 0.1 });
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.ok(out.emotions.joy < s.emotions.joy, 'joy should decay over time');
  assert.ok(out.emotions.surprise < s.emotions.surprise, 'surprise (shorter half-life) decays faster');
  assert.ok(Math.abs(Object.values(out.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-6);
});

test('advanceAgentState: a near-tie is sharpened once on the persisted state', () => {
  const s = baseState();
  s.emotions = normalizeEmotions({ joy: 0.4, anger: 0.38, calm: 0.22 });
  const out = advanceAgentState(s, cfg, s.updatedAt); // no elapsed time → pure sharpening check
  const a = out.emotions.joy;
  const b = out.emotions.anger;
  assert.ok(a / b >= 1.2 - 1e-9, `top-two ratio should reach 1.2, got ${a / b}`);
  assert.ok(a > b);
  assert.ok(Math.abs(Object.values(out.emotions).reduce((x, y) => x + y, 0) - 1) < 1e-6);
  assert.equal(s.emotions.anger, 0.38, 'input state not mutated');
});

test('advanceAgentState: sleepiness holds outside slots, follows schedule rate inside', () => {
  // No schedule → sleepiness holds steady regardless of the clock window.
  const s = baseState();
  s.sleepiness = 25;
  const out = advanceAgentState(s, cfg, TUE_1803);
  assert.equal(out.sleepiness, 25, 'no active slot → sleepiness holds');

  // Inside a slot with sleepinessRate=-1 from 30 over 1h → 30·e^-1 ≈ 11.04 (toward 0)
  const slotCfg = resolveConfig({
    timezone: TZ,
    scheduleItems: [{
      id: 'rest', title: 'Rest', weekday: 2, start: '18:00', end: '19:00', note: '',
      sleepinessRate: -1, tauHours: 1,
    }],
  });
  const n = baseState();
  n.sleepiness = 30;
  const outNight = advanceAgentState(n, slotCfg, TUE_1803);
  assert.ok(outNight.sleepiness > 0 && outNight.sleepiness < 30, 'negative rate moves sleepiness toward 0');
  assert.ok(outNight.sleepiness < 15, 'should be past halfway with |rate|=1 over 1h');

  // A slot with rate=0 holds sleepiness even though a slot is active.
  const holdCfg = resolveConfig({
    timezone: TZ,
    scheduleItems: [{
      id: 'flat', title: 'Flat', weekday: 2, start: '18:00', end: '19:00', note: '',
      sleepinessRate: 0,
    }],
  });
  const h = baseState();
  h.sleepiness = 30;
  assert.equal(advanceAgentState(h, holdCfg, TUE_1803).sleepiness, 30, 'rate 0 holds inside slot');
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
  assert.equal(out.emotions.calm, 1, 'an event without deltas leaves the emotion distribution unchanged');
  assert.equal(out.sleepiness, 0, 'an event without deltas leaves sleepiness unchanged');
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

test('defaultAgentState: initial sleepiness=initialSleepiness, initial emotions fully calm', () => {
  const c = resolveConfig({ initialSleepiness: 30, emotions: { categories: [{ id: 'joy', halfLifeHours: 2 }] } });
  const s = defaultAgentState('x', c);
  assert.equal(s.sleepiness, 30);
  assert.equal(s.emotions.calm, 1, 'initial emotions should be fully calm');
  assert.equal(s.emotions.joy, 0, 'non-calm emotions start at 0');
  assert.equal('emotionGrowth' in s, false);
  assert.equal('sleepinessRate' in s, false);
  assert.ok(Math.abs(Object.values(s.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-9);
});
