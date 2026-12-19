import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectToDeltas, retrospectiveToDeltas, affectMagnitude,
  repeatDiscountFactor,
  phaseDelta, maskingOf, adapt,
  activityPlan, isCueOnset,
  CBT_NADIR_HOUR, ZEITGEBER_WEIGHT, RETROSPECTIVE_WEIGHT, REPEAT_DISCOUNT_RHO,
  emptyBridgeRuntime, sanitizeBridgeRuntime, toCoreState, initialCoreState,
  toCoreConfig, advance,
} from '../src/bridge/index.ts';
import { coreConfigFor, EMOTION_IDS } from '../src/core/index.ts';

const cfg = coreConfigFor('balanced');
const DAY_MS = 86_400_000;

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

/* ------------------------------------------------ GATE 2: repeat-report de-duplication */
test('repeat discount decays by rho^(n-1)', () => {
  assert.equal(repeatDiscountFactor(1), 1);
  assert.ok(Math.abs(repeatDiscountFactor(2) - REPEAT_DISCOUNT_RHO) < 1e-9);
  assert.ok(repeatDiscountFactor(3) < repeatDiscountFactor(2));
});

function joyDeltaOf(events, fallback) {
  const set = events.find((e) => e.kind === 'affectSet' && e.deltas && e.deltas.joy !== undefined);
  return set ? set.deltas.joy : fallback;
}

test('adapt: a varied turn is exempt from de-duplication', () => {
  const records = { joy: { at: 0, count: 5 } };
  const ctx = { now: 1000, localHour: 12 };
  const single = adapt([{ kind: 'affectDelta', at: 1000, deltas: { joy: 1 }, source: 'self' }], { ...emptyBridgeRuntime(), habituation: records }, ctx);
  const varied = adapt([{ kind: 'affectDelta', at: 1000, deltas: { joy: 1, trust: 1 }, source: 'self' }], { ...emptyBridgeRuntime(), habituation: records }, ctx);
  assert.ok(joyDeltaOf(single.events, 0) < joyDeltaOf(varied.events, 0), 'single emotion is damped, varied is not');
  assert.equal(joyDeltaOf(varied.events, 0), 1);
});

test('adapt: de-duplication window resets after expiry', () => {
  const runtime = { ...emptyBridgeRuntime(), habituation: { joy: { at: 0, count: 9 } } };
  const late = adapt([{ kind: 'affectDelta', at: 3 * 60 * 60 * 1000 + 1, deltas: { joy: 1 }, source: 'self' }], runtime, { now: 3 * 60 * 60 * 1000 + 1, localHour: 12 });
  assert.equal(joyDeltaOf(late.events, 0), 1);
  assert.equal(late.runtime.habituation.joy.count, 1);
});

/* ------------------------------------------------ GATE 3: time dual channel */
test('PRC: before nadir delays (+), after advances (-), light > social', () => {
  const before = phaseDelta('light', 1, (CBT_NADIR_HOUR - 3 + 24) % 24);
  const after = phaseDelta('light', 1, (CBT_NADIR_HOUR + 3) % 24);
  assert.ok(before > 0, 'before nadir -> positive delay');
  assert.ok(after < 0, 'after nadir -> negative advance');
  assert.ok(phaseDelta('light', 1, 2) > phaseDelta('social', 1, 2));
});

test('PRC reference is endogenous: a phase shift moves the nadir with the clock', () => {
  // At wall-clock 08:00 the unshifted clock is after nadir → advance (−).
  const hour = CBT_NADIR_HOUR + 3;
  const unshifted = phaseDelta('light', 1, hour, 0);
  assert.ok(unshifted < 0, 'after the unshifted nadir → advance');
  // A +6h phase delay puts the endogenous nadir at 11:00, so 08:00 is now
  // BEFORE it → delay (+). A fixed 05:00 reference would wrongly still advance.
  const shifted = phaseDelta('light', 1, hour, 6);
  assert.ok(shifted > 0, 'after shifting the clock, the same cue delays instead');
  // At the shifted nadir itself the effect is exactly zero.
  assert.equal(phaseDelta('light', 1, CBT_NADIR_HOUR + 6, 6), 0);
});

test('masking is display-only negative correction, light strongest, social zero', () => {
  assert.ok(maskingOf('light', 1) < 0);
  assert.ok(maskingOf('light', 1) < maskingOf('meal', 1));
  assert.equal(maskingOf('social', 1), 0);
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

test('adapt: sleepState -> sleepTarget mode event, no phase/masking', () => {
  const r = adapt([{ kind: 'sleepState', at: 0, mode: 'asleep' }], emptyBridgeRuntime(), { now: 0, localHour: 22 });
  assert.ok(r.events.some((e) => e.kind === 'sleepTarget' && e.mode === 'asleep'));
  assert.equal(r.runtime.phaseOffset, 0, 'sleep is not an entraining cue');
  assert.equal(r.masking, 0, 'sleep is not a masking stimulus');
});

test('adapt: light zeitgeber accumulates phase and masking but emits no affect', () => {
  const r = adapt([{ kind: 'zeitgeber', at: 0, type: 'light', intensity: 1 }], emptyBridgeRuntime(), { now: 0, localHour: 2 });
  assert.ok(r.runtime.phaseOffset > 0, 'phase advanced from baseline');
  assert.ok(r.masking < 0);
  assert.ok(r.events.every((e) => e.kind !== 'affectSet'));
});

test('adapt: suppression is expression-only; reappraisal emits a core gate', () => {
  const sup = adapt([{ kind: 'regulation', strategy: 'suppression' }], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.equal(sup.events.length, 0, 'response-focused suppression never enters the core');
  assert.equal(sup.regulation, 'suppression');

  const reap = adapt([{ kind: 'regulation', strategy: 'reappraisal', strength: 0.4 }], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.ok(reap.events.some((e) => e.kind === 'reappraisal' && Math.abs(e.strength - 0.4) < 1e-9), 'antecedent reappraisal becomes a core gate');
  assert.equal(reap.regulation, 'reappraisal');
});

test('adapt: dose becomes sleepDose/frictionDose, negative becomes sleepRelief', () => {
  const r = adapt([
    { kind: 'dose', at: 0, sleep: 5, friction: 2 },
    { kind: 'dose', at: 0, sleep: -3 },
  ], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.ok(r.events.some((e) => e.kind === 'sleepDose' && e.points === 5));
  assert.ok(r.events.some((e) => e.kind === 'sleepRelief' && e.points === 3));
  assert.ok(r.events.some((e) => e.kind === 'frictionDose' && e.points === 2));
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

test('activityPlan: observable activity maps to lawful channels, rest never reverses S', () => {
  const sleep = activityPlan('sleep', 1);
  assert.equal(sleep.sleepMode, 'asleep');
  assert.equal(sleep.zeitgeber, null);

  const work = activityPlan('work', 1);
  assert.equal(work.sleepMode, null);
  assert.ok(work.tauWakeFactor < 1, 'work shortens tauWake -> faster rise');

  const rest = activityPlan('rest', 1);
  assert.equal(rest.sleepMode, null);
  assert.ok(rest.tauWakeFactor > 1, 'rest lengthens tauWake -> slower rise');
  assert.ok(rest.tauWakeFactor > 0, 'factor stays positive: awake S never reverses');

  assert.equal(activityPlan('meal', 1).zeitgeber, 'meal');
  assert.equal(activityPlan('social', 1).zeitgeber, 'social');
  assert.equal(activityPlan('exercise', 1).zeitgeber, 'exercise');
  assert.equal(activityPlan('light', 1).zeitgeber, 'light');
  assert.equal(activityPlan('screen', 1).zeitgeber, null);
  assert.equal(activityPlan('work', 0).tauWakeFactor, 1, 'zero intensity = baseline');
  assert.equal(isCueOnset('12:00', 12.2), true);
  assert.equal(isCueOnset('12:00', 14), false, 'cue fires only at onset');
});

test('facade.advance: awake activity modulates ONE drift law, never an additive dose', () => {
  const t0 = 0;
  const H = 3_600_000;
  const core = { ...initialCoreState(cfg, t0), S: 40 };
  const base = { core, runtime: emptyBridgeRuntime(), config: cfg, now: t0 + 3 * H, localHour: 12 };
  const idle = advance(base);
  const busy = advance({ ...base, plan: activityPlan('work', 1) });
  const calm = advance({ ...base, plan: activityPlan('rest', 1) });
  const asleep = advance({ ...base, plan: activityPlan('sleep', 1) });
  assert.ok(busy.core.S > idle.core.S, 'work raises S faster via shorter tauWake');
  assert.ok(calm.core.S < idle.core.S, 'rest raises S slower via longer tauWake');
  assert.ok(calm.core.S > core.S, 'awake S ALWAYS rises, even during rest');
  assert.ok(asleep.core.S < core.S, 'only sleep recovers S');
  assert.ok(busy.core.S <= cfg.sleep.ceiling && calm.core.S <= cfg.sleep.ceiling);
  assert.equal(Object.keys(core).includes('activityRate'), false);
});

test('facade.advance: sleep kind selects mode without any title text', () => {
  const t0 = 0;
  const H = 3_600_000;
  const core = { ...initialCoreState(cfg, t0), S: 80 };
  const s = advance({
    core, runtime: emptyBridgeRuntime(), config: cfg, now: t0 + 2 * H, localHour: 23,
    plan: activityPlan('sleep', 1),
  });
  assert.ok(s.core.S < core.S, 'sleep recovers S from the declared kind alone');
});

test('facade.advance: an entraining cue fires once per slot per day', () => {
  const t0 = 0;
  const H = 3_600_000;
  const base = {
    core: initialCoreState(cfg, t0), runtime: emptyBridgeRuntime(), config: cfg,
    localHour: 2, plan: activityPlan('light', 1), cueOnset: true, cueKey: 'morning-light',
  };
  const first = advance({ ...base, now: t0 });
  assert.ok(Math.abs(first.runtime.phaseOffset) > 0, 'first onset shifts phase');
  assert.equal(first.runtime.cueAt['morning-light'], t0, 'cue recorded in ledger');
  // Same slot, later turn in the onset window: ledger blocks a second PRC.
  const second = advance({ ...base, now: t0 + 20 * 60_000, runtime: first.runtime });
  assert.equal(second.runtime.phaseOffset, first.runtime.phaseOffset, 'no double phase shift');
  // A different day re-arms the same cue.
  const nextDay = advance({ ...base, now: t0 + DAY_MS, runtime: second.runtime });
  assert.ok(Math.abs(nextDay.runtime.phaseOffset) > Math.abs(first.runtime.phaseOffset), 'next day cue fires again');
  // No slot id -> no ledger -> cue cannot be distinguished, so it is skipped.
  const skipped = advance({ ...base, now: t0, cueKey: undefined });
  assert.equal(skipped.runtime.phaseOffset, 0, 'cue without a stable key is skipped');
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

test('facade.advance: sleep slot suppresses sleepRelief so τs owns recovery', () => {
  const t0 = 0;
  // Start with elevated S so relief has room to act.
  const core = { ...initialCoreState(cfg, t0), S: 80 };
  const base = { core, runtime: emptyBridgeRuntime(), config: cfg, now: t0, localHour: 22 };
  const awake = advance({ ...base, inputs: [{ kind: 'dose', at: t0, sleep: -30 }] });
  const asleep = advance({ ...base, inputs: [
    { kind: 'sleepState', at: t0, mode: 'asleep' },
    { kind: 'dose', at: t0, sleep: -30 },
  ] });
  // Awake: the negative dose relieves S; asleep: it is dropped, so S stays higher.
  assert.ok(asleep.core.S > awake.core.S, 'sleepRelief must not double-count τs recovery');
  // A positive pressure pulse is still allowed during sleep.
  const disturbed = advance({ ...base, inputs: [
    { kind: 'sleepState', at: t0, mode: 'asleep' },
    { kind: 'dose', at: t0, sleep: 10 },
  ] });
  assert.ok(disturbed.core.S >= asleep.core.S - 1e-9, 'positive pressure still applies while asleep');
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

test('facade.advance forwards localHour so circadian sleepiness varies', () => {
  const t0 = 0;
  const core = { ...initialCoreState(cfg, t0), S: 50 };
  const at = (localHour) => advance({ core, runtime: emptyBridgeRuntime(), config: cfg, inputs: [], now: t0, localHour }).output.core.sleepiness;
  const spread = Math.max(...[2, 6, 12, 18, 23].map(at)) - Math.min(...[2, 6, 12, 18, 23].map(at));
  assert.ok(spread > 5, `facade circadian term must vary with hour, got spread ${spread}`);
});

/* ------------------------------------------------ config map */
test('toCoreConfig maps profile then overrides without host field names', () => {
  const c = toCoreConfig({ personality: 'reactive', affect: { coupling: 0.2 } });
  assert.equal(c.affect.coupling, 0.2);
  assert.equal(c.personality.neuroticism > 0, true);
  for (const id of EMOTION_IDS) assert.ok(c.dynamics[id]);
});
