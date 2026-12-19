import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectToDeltas, retrospectiveToDeltas, affectMagnitude,
  habituationFactor, applyHabituation,
  phaseDelta, maskingOf, adapt,
  CBT_NADIR_HOUR, ZEITGEBER_WEIGHT, RETROSPECTIVE_WEIGHT, HABITUATION_RHO,
  emptyBridgeRuntime, sanitizeBridgeRuntime, toCoreState, initialCoreState,
  toCoreConfig, advance,
} from '../src/bridge/index.ts';
import { coreConfigFor, EMOTION_IDS } from '../src/core/index.ts';

const cfg = coreConfigFor('balanced');

/* ------------------------------------------------ GATE 1: normalization */
test('affectMagnitude is bounded and center -> 0', () => {
  assert.equal(affectMagnitude(0, 0), 0);
  assert.ok(affectMagnitude(1, 1) <= 1 + 1e-9);
  assert.ok(affectMagnitude(5, 5) <= 1 + 1e-9, 'clamps before norm');
});

test('Russell projection: pleasant-high -> joy dominant, unpleasant-low -> sadness dominant', () => {
  const joy = projectToDeltas(0.9, 0.7);
  const sad = projectToDeltas(-0.9, -0.7);
  assert.ok(joy.joy > 0);
  assert.ok((joy.joy ?? 0) > (joy.sadness ?? 0), 'joy point lifts joy not sadness');
  assert.ok((sad.sadness ?? 0) > (sad.joy ?? 0), 'sad point lifts sadness not joy');
});

test('labels restrict projection to named emotions', () => {
  const d = projectToDeltas(0.9, 0.7, ['joy', 'trust']);
  const keys = Object.keys(d);
  assert.ok(keys.length <= 2);
  for (const k of keys) assert.ok(k === 'joy' || k === 'trust');
});

test('retrospective keeps only peak-end mean, down-weighted, duration ignored', () => {
  const ev = { kind: 'retrospective', at: 0, window: 600, peak: 0.8, end: 0.4, valence: 1 };
  const a = retrospectiveToDeltas(ev);
  const b = retrospectiveToDeltas({ ...ev, window: 1 });
  assert.deepEqual(a, b, 'window does not affect the result');
  const momentary = projectToDeltas(0.6, 0);
  assert.ok((a.joy ?? 0) <= (momentary.joy ?? 0) + 1e-9, 'retrospective not stronger than momentary');
  assert.ok(Math.abs(RETROSPECTIVE_WEIGHT - 0.5) < 1e-9);
});

/* ------------------------------------------------ GATE 2: habituation */
test('habituation factor decays by rho^(n-1)', () => {
  assert.equal(habituationFactor(1), 1);
  assert.ok(Math.abs(habituationFactor(2) - HABITUATION_RHO) < 1e-9);
  assert.ok(habituationFactor(3) < habituationFactor(2));
});

test('varied turn is exempt from habituation', () => {
  const records = { joy: { at: 0, count: 5 } };
  const single = applyHabituation({ joy: 1 }, records, 1000);
  const varied = applyHabituation({ joy: 1, trust: 1 }, records, 1000);
  assert.ok(single.deltas.joy < varied.deltas.joy, 'single emotion is damped, varied is not');
  assert.equal(varied.deltas.joy, 1);
});

test('habituation window resets after expiry', () => {
  const records = { joy: { at: 0, count: 9 } };
  const late = applyHabituation({ joy: 1 }, records, 3 * 60 * 60 * 1000 + 1);
  assert.equal(late.deltas.joy, 1);
  assert.equal(late.records.joy.count, 1);
});

/* ------------------------------------------------ GATE 3: time dual channel */
test('PRC: before nadir delays (+), after advances (-), light > social', () => {
  const before = phaseDelta('light', 1, (CBT_NADIR_HOUR - 3 + 24) % 24);
  const after = phaseDelta('light', 1, (CBT_NADIR_HOUR + 3) % 24);
  assert.ok(before > 0, 'before nadir -> positive delay');
  assert.ok(after < 0, 'after nadir -> negative advance');
  assert.ok(phaseDelta('light', 1, 2) > phaseDelta('social', 1, 2));
  assert.equal(phaseDelta('sleep', 1, 2), 0, 'sleep/wake carry no PRC');
});

test('masking is display-only negative correction, light strongest, sleep/wake zero', () => {
  assert.ok(maskingOf('light', 1) < 0);
  assert.ok(maskingOf('light', 1) < maskingOf('meal', 1));
  assert.equal(maskingOf('sleep', 1), 0);
  assert.equal(maskingOf('wake', 1), 0);
});

/* ------------------------------------------------ runtime sanitize */
test('sanitizeBridgeRuntime clamps phase and filters records', () => {
  const habituation = JSON.parse('{"joy":{"at":1,"count":2},"__proto__":{"at":1,"count":1}}');
  const s = sanitizeBridgeRuntime({ phaseOffset: 999, habituation });
  assert.ok(s.phaseOffset <= 12);
  assert.ok(s.habituation.joy);
  assert.equal(Object.hasOwn(s.habituation, '__proto__'), false, 'proto key filtered');
  assert.deepEqual(sanitizeBridgeRuntime(null), emptyBridgeRuntime());
});

/* ------------------------------------------------ adapt orchestration */
test('adapt: affect input produces one affectSet event', () => {
  const r = adapt([{ kind: 'affect', at: 0, valence: 0.9, arousal: 0.6, source: 'self' }], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'affectSet');
  assert.equal(r.regulation, null);
  assert.equal(r.masking, 0);
});

test('adapt: sleep zeitgeber -> sleepTarget mode event', () => {
  const r = adapt([{ kind: 'zeitgeber', at: 0, type: 'sleep', intensity: 1 }], emptyBridgeRuntime(), { now: 0, localHour: 22 });
  assert.ok(r.events.some((e) => e.kind === 'sleepTarget' && e.mode === 'asleep'));
  assert.equal(r.runtime.phaseOffset, 0);
});

test('adapt: light zeitgeber accumulates phase and masking but emits no affect', () => {
  const r = adapt([{ kind: 'zeitgeber', at: 0, type: 'light', intensity: 1 }], emptyBridgeRuntime(), { now: 0, localHour: 2 });
  assert.ok(r.runtime.phaseOffset > 0, 'phase advanced from baseline');
  assert.ok(r.masking < 0);
  assert.ok(r.events.every((e) => e.kind !== 'affectSet'));
});

test('adapt: regulation never becomes a core event', () => {
  const r = adapt([{ kind: 'regulation', strategy: 'suppression' }], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.equal(r.events.length, 0);
  assert.equal(r.regulation, 'suppression');
});

test('adapt: dose becomes sleepDose/frictionDose, negative ignored', () => {
  const r = adapt([
    { kind: 'dose', at: 0, sleep: 5, friction: 2 },
    { kind: 'dose', at: 0, sleep: -3 },
  ], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.ok(r.events.some((e) => e.kind === 'sleepDose' && e.points === 5));
  assert.ok(r.events.some((e) => e.kind === 'frictionDose' && e.points === 2));
  assert.equal(r.events.filter((e) => e.kind === 'sleepDose').length, 1, 'negative dose dropped');
});

test('adapt: output becomes one outputs event', () => {
  const r = adapt([{ kind: 'output', runId: 'r1', text: 10, voice: 0, sticker: 1, media: 0 }], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.ok(r.events.some((e) => e.kind === 'outputs'));
});

/* ------------------------------------------------ facade: single step + freeze */
test('facade.advance runs once: masking changes display only, not S', () => {
  const t0 = 0;
  const core = initialCoreState(cfg, t0);
  const rt = emptyBridgeRuntime();
  const dry = advance({ core, runtime: rt, config: cfg, inputs: [], now: t0, localHour: 12 });
  const lit = advance({
    core, runtime: rt, config: cfg,
    inputs: [{ kind: 'zeitgeber', at: t0, type: 'light', intensity: 1 }],
    now: t0, localHour: 12,
  });
  assert.equal(lit.core.S, dry.core.S, 'homeostatic S untouched by masking');
  assert.ok(lit.output.displaySleepiness <= dry.output.displaySleepiness, 'light lowers displayed sleepiness');
  assert.ok(Object.isFrozen(lit.output));
});

test('facade.advance: phase shift moves alerting peak on a copy, config unchanged', () => {
  const t0 = 0;
  const core = initialCoreState(cfg, t0);
  const rt = emptyBridgeRuntime();
  const basePeak = cfg.sleep.alertPeakHour;
  advance({
    core, runtime: rt, config: cfg,
    inputs: [{ kind: 'zeitgeber', at: t0, type: 'light', intensity: 1 }],
    now: t0, localHour: 2,
  });
  assert.equal(cfg.sleep.alertPeakHour, basePeak, 'input config never mutated');
});

test('facade.advance: one affect input changes intensities', () => {
  const t0 = 0;
  const core = initialCoreState(cfg, t0);
  const before = advance({ core, runtime: emptyBridgeRuntime(), config: cfg, inputs: [], now: t0, localHour: 12 });
  const after = advance({
    core, runtime: emptyBridgeRuntime(), config: cfg,
    inputs: [{ kind: 'affect', at: t0, valence: 0.9, arousal: 0.7, source: 'self' }],
    now: t0, localHour: 12,
  });
  assert.ok(after.output.core.intensities.joy > before.output.core.intensities.joy);
  assert.ok(after.output.core.applied >= 1);
});

/* ------------------------------------------------ config map */
test('toCoreConfig maps profile then overrides without host field names', () => {
  const c = toCoreConfig({ personality: 'reactive', affect: { coupling: 0.2 } });
  assert.equal(c.affect.coupling, 0.2);
  assert.equal(c.personality.neuroticism > 0, true);
  for (const id of EMOTION_IDS) assert.ok(c.dynamics[id]);
});
