/**
 * PsycheFlow core — scientific invariant suite.
 * Machine-checkable definition of "rigorous": semigroup, boundedness,
 * monotonicity, determinism, coexistence, Big-Five mapping, empirical decay
 * ordering and the two-process sleep law. No host imports.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EMOTION_IDS, AFFECT_POSITIONS, couplingMatrix, oppositeOf, wheelAngle,
  logit, sigmoid, relax, saturate, linearDrift, damped, circadian, num, clamp, asRecord,
  coreConfigFor, mergeCoreConfig, sanitizeAffect, personalityOf, profileLine,
  DRIFT_SLOPE_PER_HOUR, PROFILE_IDS,
  initialState, sanitizeState, step,
} from '../src/core/index.ts';

const H = 3_600_000;
const cfg = coreConfigFor('balanced');

test('sleepRelief is the signed twin of sleepDose: saturating toward floor', () => {
  const s0 = { ...initialState(cfg, 0), S: 50 };
  const up = step(s0, 0, cfg, [{ kind: 'sleepDose', points: 25 }]).state.S;
  const down = step(s0, 0, cfg, [{ kind: 'sleepRelief', points: 25 }]).state.S;
  assert.ok(up > 50, 'dose adds pressure');
  assert.ok(down < 50, 'relief really lowers pressure');
  assert.ok(down >= cfg.sleep.floor, 'relief stays bounded');
  // Symmetric doses at the same span: one moves up, the other down.
  assert.ok(Math.abs((up - 50) - (50 - down)) < 1e-6, 'saturating maps are symmetric');
});

test('localHour event drives the circadian readout', () => {
  const s0 = { ...initialState(cfg, 0), S: 50 };
  const at = (hour) => step(s0, 0, cfg, [{ kind: 'localHour', hour }]).sleepiness;
  const spread = Math.max(...[2, 6, 12, 18, 23].map(at)) - Math.min(...[2, 6, 12, 18, 23].map(at));
  assert.ok(spread > 5, `circadian term must vary with local hour, got spread ${spread}`);
});

test('semigroup: relax(t1+t2) = relax(t2)∘relax(t1)', () => {
  for (const [x, target, rate] of [[0, 100, 0.05], [80, 20, 0.3], [50, 50, 1]]) {
    const a = relax(relax(x, target, rate, 1.5), target, rate, 2.5);
    const b = relax(x, target, rate, 4);
    assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  }
});

test('semigroup: saturate doses are additive', () => {
  const a = saturate(saturate(10, 3, 100, 100), 7, 100, 100);
  const b = saturate(10, 10, 100, 100);
  assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
});

test('saturate is total: non-finite or non-positive scale is a no-op', () => {
  assert.equal(saturate(42, 5, 100, NaN), 42);
  assert.equal(saturate(42, 5, 100, Infinity), 42);
  assert.equal(saturate(42, 5, 100, 0), 42);
  assert.equal(saturate(42, 5, 100, -10), 42);
});

test('asRecord: only plain objects pass; null/array/primitive → {}', () => {
  assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
  assert.deepEqual(asRecord(null), {});
  assert.deepEqual(asRecord([1, 2]), {});
  assert.deepEqual(asRecord('x'), {});
  assert.deepEqual(asRecord(42), {});
});

test('mood drift is LINEAR, bounded, and semigroup-exact (Jangraw 2023)', () => {
  const s = DRIFT_SLOPE_PER_HOUR;
  assert.ok(Math.abs(s - 0.138 / (7.3 / 60)) < 1e-12, 'slope from -13.8% / 7.3 min');
  assert.ok(Math.abs(linearDrift(0, s, 0.2) - (-s * 0.2)) < 1e-12, 'linear, not exponential');
  assert.equal(linearDrift(0, s, 2), -1, 'bounded at the scale floor');
  assert.equal(linearDrift(-1, s, 10), -1, 'stays at floor');
  const split = linearDrift(linearDrift(0, s, 0.2), s, 0.3);
  const whole = linearDrift(0, s, 0.5);
  assert.ok(Math.abs(split - whole) < 1e-12, `semigroup ${split} vs ${whole}`);
  const splitSaturated = linearDrift(linearDrift(0, s, 0.8), s, 0.8);
  assert.equal(splitSaturated, linearDrift(0, s, 1.6), 'semigroup after saturation');
});

test('emotion drift over time is semigroup-exact and monotone to baseline', () => {
  const t0 = 1_000_000;
  const s0 = initialState(cfg, t0);
  const impulse = step(s0, t0, cfg, [{ kind: 'affect', emotion: 'joy', magnitude: 1 }]).state;
  const split = step(step(impulse, t0 + 2 * H, cfg).state, t0 + 6 * H, cfg);
  const whole = step(impulse, t0 + 6 * H, cfg);
  for (const id of EMOTION_IDS) {
    assert.ok(Math.abs(split.state.logits[id] - whole.state.logits[id]) < 1e-6, `${id} semigroup`);
  }
  const long = step(impulse, t0 + 500 * H, cfg);
  assert.ok(Math.abs(long.state.logits.joy - logit(cfg.dynamics.joy.baseline)) < 0.02, 'logit returns to baseline');
});

test('wheel coupling: opposites −k, adjacent +0.71k, self 1, symmetric', () => {
  const W = couplingMatrix(1);
  assert.equal(W[0][0], 1);
  const joyIdx = EMOTION_IDS.indexOf('joy');
  const sadIdx = EMOTION_IDS.indexOf(oppositeOf('joy'));
  assert.ok(Math.abs(W[joyIdx][sadIdx] + 1) < 1e-9);
  for (let i = 0; i < 8; i += 1) {
    for (let j = 0; j < 8; j += 1) assert.ok(Math.abs(W[i][j] - W[j][i]) < 1e-12);
  }
  const trustIdx = EMOTION_IDS.indexOf('trust');
  assert.ok(W[joyIdx][trustIdx] > 0.6 && W[joyIdx][trustIdx] < 0.8);
  assert.ok(Math.abs(couplingMatrix(0)[joyIdx][sadIdx]) < 1e-12);
  assert.ok(Math.abs(wheelAngle('sadness') - wheelAngle('joy') - Math.PI) < 1e-9);
});

test('mixed affect: joy and sadness can both rise when coupling < 1', () => {
  const t0 = 0;
  const s0 = initialState(cfg, t0);
  const base = step(s0, t0, cfg).intensities;
  const mixed = step(s0, t0, cfg, [
    { kind: 'affect', emotion: 'joy', magnitude: 1 },
    { kind: 'affect', emotion: 'sadness', magnitude: 1 },
  ]).intensities;
  assert.ok(mixed.joy > base.joy, 'joy rises');
  assert.ok(mixed.sadness > base.sadness, 'sadness also rises (no conservation)');
});

test('intensities are independent: not normalized, inside (0,1)', () => {
  const out = step(initialState(cfg, 0), 0, cfg, [
    { kind: 'affectSet', deltas: { joy: 1, trust: 1, fear: 1, anger: 1 } },
  ]);
  const sum = EMOTION_IDS.reduce((a, id) => a + out.intensities[id], 0);
  assert.ok(sum > 1.5, `sum ${sum} is not forced to 1`);
  for (const id of EMOTION_IDS) {
    assert.ok(out.intensities[id] > 0 && out.intensities[id] < 1, `${id} in (0,1)`);
  }
});

test('damping is odd, monotone, bounded; sigmoid/logit inverse', () => {
  for (const k of [1, 2.5, 5]) {
    assert.ok(Math.abs(damped(-0.7, k) + damped(0.7, k)) < 1e-12);
    assert.ok(damped(0.3, k) < damped(0.6, k));
    assert.ok(Math.abs(damped(1, k) - 1) < 1e-12);
    assert.ok(Math.abs(damped(-1, k) + 1) < 1e-12);
  }
  for (const p of [0.05, 0.3, 0.7, 0.95]) assert.ok(Math.abs(sigmoid(logit(p)) - p) < 1e-9);
});

test('sleep: Process S rises awake, falls asleep, semigroup holds', () => {
  const t0 = 0;
  const s = initialState(cfg, t0);
  const awake = step(s, t0 + 5 * H, cfg).state.S;
  assert.ok(awake > s.S, 'S rises while awake');
  const asleep = step({ ...s, S: 80 }, t0 + 2 * H, cfg, [{ kind: 'sleepTarget', mode: 'asleep' }]).state.S;
  assert.ok(asleep < 80, 'S falls while asleep');

  const s2 = { ...s, S: 40 };
  const cfgHold = mergeCoreConfig(cfg, { sleep: { circadianAmplitude: 0 } });
  const a = step(step(s2, 2 * H, cfgHold, [{ kind: 'sleepTarget', mode: 'hold' }]).state, 5 * H, cfgHold, [{ kind: 'sleepTarget', mode: 'hold' }]).state.S;
  const b = step(s2, 5 * H, cfgHold, [{ kind: 'sleepTarget', mode: 'hold' }]).state.S;
  assert.ok(Math.abs(a - b) < 1e-9, `S semigroup ${a} vs ${b}`);
});

test('sleep constants match Daan/Beersma/Borbély 1984: τw=18.2h, τs=4.2h', () => {
  assert.ok(Math.abs(cfg.sleep.tauWake - 18.2) < 1e-9);
  assert.ok(Math.abs(cfg.sleep.tauSleep - 4.2) < 1e-9);
  assert.ok(cfg.sleep.tauWake > cfg.sleep.tauSleep, 'wake buildup is slower than sleep recovery');
  // Empirical asymptote check: 16 h awake should be near (but below) S∞.
  const s = step(initialState(cfg, 0), 16 * H, cfg).state.S;
  assert.ok(s > 55 && s < cfg.sleep.ceiling, `S(16h awake)=${s}`);
});

test('circadian: alert peak 17:00, sleepiness trough ≈ 05:00 (human 4–6am dip)', () => {
  const s = initialState(cfg, 0);
  assert.equal(cfg.sleep.alertPeakHour, 17);
  const atPeak = step(s, 0, cfg, [{ kind: 'localHour', hour: 17 }]).sleepiness;
  const atTrough = step(s, 0, cfg, [{ kind: 'localHour', hour: 5 }]).sleepiness;
  assert.ok(atTrough > atPeak, `${atTrough} > ${atPeak}`);
  assert.ok(Math.abs(circadian(17, 17) - 1) < 1e-9);
  assert.ok(Math.abs(circadian(5, 17) + 1) < 1e-9);
});

test('mood drift: declines linearly with rest, recovered by stimulation, bounded', () => {
  const t0 = 0;
  const s0 = initialState(cfg, t0);
  const r1 = step(s0, t0 + 0.2 * H, cfg);
  const r2 = step(s0, t0 + 0.4 * H, cfg);
  assert.ok(Math.abs((r1.state.drift - r2.state.drift) - cfg.affect.driftPerHour * 0.2) < 1e-9,
    'equal time windows produce equal drift drops before saturation');
  const rested = step(s0, t0 + 2 * H, cfg);
  assert.equal(rested.state.drift, -1, 'drift saturates at the floor');
  assert.ok(rested.coreAffect.valence < 0, 'valence follows the drift');
  const stimulated = step(rested.state, t0 + 2 * H, cfg, [
    { kind: 'affect', emotion: 'joy', magnitude: 1 },
    { kind: 'affect', emotion: 'trust', magnitude: 0.8 },
  ]);
  assert.ok(stimulated.state.drift > rested.state.drift, 'stimulation pulls drift back');
  const forever = step(s0, t0 + 100_000 * H, cfg);
  assert.ok(forever.state.drift >= -1 && forever.state.drift <= 0, 'drift bounded in [-1,0]');
});

test('half-life ORDER matches Scherer/Wallbott 1994 and Verduyn 2009', () => {
  const h = cfg.dynamics;
  const order = ['surprise', 'fear', 'disgust', 'anger', 'joy', 'anticipation', 'trust', 'sadness'];
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(h[order[i - 1]].halfLifeHours < h[order[i]].halfLifeHours,
      `${order[i - 1]} (${h[order[i - 1]].halfLifeHours}h) < ${order[i]} (${h[order[i]].halfLifeHours}h)`);
  }
  assert.ok(h.sadness.halfLifeHours / h.surprise.halfLifeHours > 20, 'sadness is by far the longest');
});

test('Russell coordinates: measured arousal signs, no second V-shape term', () => {
  const p = AFFECT_POSITIONS;
  assert.ok(p.trust.arousal > 0, 'trust is not a low-arousal state');
  assert.ok(p.sadness.valence < 0 && p.sadness.arousal < 0, 'sadness: negative/calm quadrant');
  assert.ok(p.surprise.arousal > p.joy.arousal && p.joy.arousal > 0, 'surprise > joy > neutral arousal');
  assert.ok(p.anger.arousal > 0.5 && p.fear.arousal > 0.5, 'anger/fear high arousal');
  assert.ok(!('vShape' in sanitizeAffect({})), 'no Kuppens V term is re-applied to measured positions');
  // Read-out arousal must be exactly the intensity-weighted measured coordinate.
  const out = step(initialState(cfg, 0), 0, cfg);
  const origin = EMOTION_IDS.reduce((a, id) => a + AFFECT_POSITIONS[id].arousal, 0) / EMOTION_IDS.length;
  let weighted = 0;
  let mass = 0;
  for (const id of EMOTION_IDS) {
    weighted += AFFECT_POSITIONS[id].arousal * out.intensities[id];
    mass += out.intensities[id];
  }
  assert.ok(Math.abs(out.coreAffect.arousal - (weighted / mass - origin)) < 1e-12,
    'arousal comes from measured coordinates only');
});

test('Big Five: E→positive baseline, N→negative baseline and slower recovery', () => {
  const hiE = coreConfigFor({ extraversion: 1 });
  const loE = coreConfigFor({ extraversion: -1 });
  assert.ok(hiE.dynamics.joy.baseline > loE.dynamics.joy.baseline, 'extraversion raises positive baseline');

  const hiN = coreConfigFor({ neuroticism: 1 });
  const loN = coreConfigFor({ neuroticism: -1 });
  assert.ok(hiN.dynamics.sadness.baseline > loN.dynamics.sadness.baseline, 'neuroticism raises negative baseline');
  assert.ok(hiN.dynamics.sadness.halfLifeHours > loN.dynamics.sadness.halfLifeHours,
    'neuroticism slows recovery (Hemenover 2003)');
  assert.ok(hiN.affect.gain > loN.affect.gain, 'neuroticism raises reactivity');

  const hiA = coreConfigFor({ agreeableness: 1 });
  const loA = coreConfigFor({ agreeableness: -1 });
  assert.ok(hiA.dynamics.trust.baseline > loA.dynamics.trust.baseline);
  assert.ok(hiA.dynamics.anger.baseline < loA.dynamics.anger.baseline);

  assert.deepEqual(Object.keys(personalityOf('balanced')).sort(),
    ['agreeableness', 'conscientiousness', 'extraversion', 'neuroticism', 'openness']);
  assert.ok(PROFILE_IDS.every((id) => !['sanguine', 'melancholic', 'choleric', 'phlegmatic'].includes(id)),
    'no four-humour labels remain');
  assert.ok(profileLine('resilient').startsWith('Big Five:'), 'reporting uses Big Five');
});

test('profile trajectories are distinguishable by Big-Five coordinates', () => {
  const sample = (id) => {
    const c = coreConfigFor(id);
    const s = step(initialState(c, 0), 0, c, [{ kind: 'affect', emotion: 'sadness', magnitude: 1 }]).state;
    return step(s, 3 * H, c).intensities.sadness;
  };
  const resilient = sample('resilient');
  const reactive = sample('reactive');
  assert.ok(reactive > resilient + 0.1, `reactive ${reactive} > resilient ${resilient}`);
  for (const id of PROFILE_IDS) {
    const c = coreConfigFor(id);
    assert.ok(c.dynamics.joy.baseline > 0 && c.dynamics.joy.baseline < 1);
    assert.ok(c.affect.coupling >= 0 && c.affect.coupling <= 1);
    assert.ok(Math.abs(c.sleep.tauSleep - 4.2) < 1e-9, 'sleep physiology is not reparameterized by personality');
  }
});

test('determinism, bounds and fuzz: no NaN, no out-of-range under random events', () => {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const kinds = ['affect', 'affectSet', 'sleepDose', 'frictionDose', 'outputs', 'localHour'];
  for (let run = 0; run < 40; run += 1) {
    const c = coreConfigFor(EMOTION_IDS[run % 8] === 'joy' ? 'balanced' : EMOTION_IDS[run % 2] === 'trust' ? 'resilient' : 'sensitive');
    let s = initialState(c, 0);
    let t = 0;
    for (let k = 0; k < 12; k += 1) {
      t += Math.floor(rnd() * 6 * H);
      const kind = kinds[Math.floor(rnd() * kinds.length)];
      let ev;
      if (kind === 'affect') ev = { kind, emotion: EMOTION_IDS[Math.floor(rnd() * 8)], magnitude: rnd() * 2 - 1 };
      else if (kind === 'affectSet') ev = { kind, deltas: { joy: rnd() * 2 - 1, fear: rnd() * 2 - 1 } };
      else if (kind === 'sleepDose') ev = { kind, points: rnd() * 40 - 10 };
      else if (kind === 'frictionDose') ev = { kind, points: rnd() * 40 - 10 };
      else if (kind === 'outputs') ev = { kind, counts: { textLength: rnd() * 2000, voiceChars: rnd() * 1000, stickerCount: rnd() * 10, mediaCount: rnd() * 5 } };
      else ev = { kind, hour: rnd() * 24 };
      const out = step(s, t, c, [ev]);
      s = out.state;
      assert.ok(Number.isFinite(out.sleepiness) && out.sleepiness >= 0 && out.sleepiness <= 100);
      assert.ok(Number.isFinite(s.S) && s.S >= c.sleep.floor && s.S <= c.sleep.ceiling);
      assert.ok(s.friction >= 0 && s.friction <= 100);
      assert.ok(s.drift >= -1 && s.drift <= 0);
      for (const id of EMOTION_IDS) {
        assert.ok(Number.isFinite(out.intensities[id]) && out.intensities[id] > 0 && out.intensities[id] < 1);
      }
    }
  }
  const s = initialState(cfg, 0);
  const a = step(s, H, cfg, [{ kind: 'affect', emotion: 'anger', magnitude: 0.7 }]);
  const b = step(s, H, cfg, [{ kind: 'affect', emotion: 'anger', magnitude: 0.7 }]);
  assert.deepEqual(a, b, 'identical inputs produce identical outputs');
});

test('events at the same instant commute; affect cap enforced', () => {
  const t0 = 0;
  const s = initialState(cfg, t0);
  const e1 = { kind: 'affect', emotion: 'joy', magnitude: 0.8 };
  const e2 = { kind: 'affect', emotion: 'trust', magnitude: 0.5 };
  const ab = step(s, t0, cfg, [e1, e2]);
  const ba = step(s, t0, cfg, [e2, e1]);
  assert.ok(Math.abs(ab.state.logits.joy - ba.state.logits.joy) < 1e-9);
  const capped = step(s, t0, cfg, [
    { kind: 'affect', emotion: 'joy', magnitude: 1 },
    { kind: 'affect', emotion: 'trust', magnitude: 0.9 },
    { kind: 'affect', emotion: 'fear', magnitude: 0.8 },
    { kind: 'affect', emotion: 'anger', magnitude: 0.7 },
  ]);
  assert.equal(capped.applied, 3);
  assert.equal(capped.ignored, 1);
});

test('num/clamp/damped: total on non-finite and out-of-range inputs', () => {
  assert.equal(num('x', 999, 0, 1), 1, 'fallback itself is clamped');
  assert.equal(num(NaN, -50, 0, 1), 0, 'negative fallback clamped to lo');
  assert.equal(num(0.5, 0, 0, 1), 0.5);
  assert.equal(clamp(Infinity, 0, 100), 0);
  assert.equal(clamp(42, 10, 10), 10);
  for (const k of [0.5, 2.5, 6]) {
    for (const u of [-100, -2, -1, -0.3, 0, 0.3, 1, 2, 100]) {
      const g = damped(u, k);
      assert.ok(Number.isFinite(g) && Math.abs(g) <= 1 + 1e-12, `g(${u},${k})=${g} bounded`);
    }
  }
});

test('pulse superposition: independent stimuli add their damped responses', () => {
  const split = step(initialState(cfg, 0), 0, cfg, [
    { kind: 'affect', emotion: 'joy', magnitude: 0.4 },
    { kind: 'affect', emotion: 'joy', magnitude: 0.4 },
  ]);
  const fused = step(initialState(cfg, 0), 0, cfg, [
    { kind: 'affectSet', deltas: { joy: 0.8 } },
  ]);
  assert.ok(split.state.logits.joy > fused.state.logits.joy + 0.1,
    `split ${split.state.logits.joy} > fused ${fused.state.logits.joy}`);
  assert.equal(split.applied, 2, 'both independent pulses count toward stimulus');
});

test('affect and affectSet forms are interchangeable for a single impulse', () => {
  const viaEvent = step(initialState(cfg, 0), 0, cfg, [{ kind: 'affect', emotion: 'fear', magnitude: 0.6 }]);
  const viaSet = step(initialState(cfg, 0), 0, cfg, [{ kind: 'affectSet', deltas: { fear: 0.6 } }]);
  for (const id of EMOTION_IDS) {
    assert.ok(Math.abs(viaEvent.state.logits[id] - viaSet.state.logits[id]) < 1e-12, `${id} logit matches`);
    assert.ok(Math.abs(viaEvent.intensities[id] - viaSet.intensities[id]) < 1e-12, `${id} intensity matches`);
  }
});

test('coreAffect is a mean-centered intensity-weighted centroid (no ad-hoc offsets)', () => {
  const out = step(initialState(cfg, 0), 0, cfg);
  assert.ok(Math.abs(out.coreAffect.valence) < 0.35, `valence ${out.coreAffect.valence} near center`);
  assert.ok(Math.abs(out.coreAffect.arousal) < 0.35, `arousal ${out.coreAffect.arousal} near center`);
  const rested = step(initialState(cfg, 0), 0.4 * H, cfg);
  assert.ok(rested.coreAffect.valence < out.coreAffect.valence, 'rest pulls valence down via readout only');
});

test('mood congruence: positive lifts, negative depresses, relief lifts mood', () => {
  // Start mid-drift so both directions are observable (from −1 a depressor is clamped).
  const mid = step(initialState(cfg, 0), 0.44 * H, cfg).state;
  const apply = (emotion, magnitude) =>
    step(mid, 0.44 * H, cfg, [{ kind: 'affect', emotion, magnitude }]).state.drift - mid.drift;
  assert.ok(apply('joy', 1) > 0, 'joy lifts mood');
  assert.ok(apply('trust', 1) > 0, 'trust lifts mood');
  assert.ok(apply('sadness', 1) < 0, 'sadness DEPRESSES mood (old |g| bug lifted it)');
  assert.ok(apply('fear', 1) < 0, 'fear depresses mood');
  assert.ok(apply('sadness', -1) > 0, 'relieving sadness lifts mood');
  assert.ok(apply('joy', -1) < 0, 'losing joy depresses mood');
  // Magnitude of +joy and +sadness drive must match (both valence |0.8|), opposite signs.
  assert.ok(Math.abs(apply('joy', 1) + apply('sadness', 1)) < 1e-9, 'equal magnitude, opposite sign');
});

test('gain and driftGain are independent: neither leaks into the other mechanism', () => {
  const mid = step(initialState(cfg, 0), 0.44 * H, cfg).state;
  const base = step(mid, 0.44 * H, cfg, [{ kind: 'affect', emotion: 'joy', magnitude: 1 }]);
  const hiGain = mergeCoreConfig(cfg, { affect: { gain: cfg.affect.gain * 2 } });
  const a = step(mid, 0.44 * H, hiGain, [{ kind: 'affect', emotion: 'joy', magnitude: 1 }]);
  assert.ok(Math.abs(a.state.logits.joy - base.state.logits.joy) > 0.5, 'gain changes impulse logits');
  assert.ok(Math.abs(a.state.drift - base.state.drift) < 1e-12, 'gain does NOT change drift');

  const noDriftGain = mergeCoreConfig(cfg, { affect: { driftGain: 0 } });
  const b = step(mid, 0.44 * H, noDriftGain, [{ kind: 'affect', emotion: 'joy', magnitude: 1 }]);
  assert.ok(Math.abs(b.state.logits.joy - base.state.logits.joy) < 1e-12, 'driftGain does NOT change logits');
  assert.ok(Math.abs(b.intensities.joy - base.intensities.joy) > 0.01, 'driftGain changes read-out intensity');
  assert.ok(Math.abs(b.state.drift - base.state.drift) < 1e-12, 'driftGain does NOT change drift state');
});

test('moodRecovery is configurable: zero disables mood-congruent drive', () => {
  const noRecovery = mergeCoreConfig(cfg, { affect: { moodRecovery: 0 } });
  const mid = step(initialState(noRecovery, 0), 0.44 * H, noRecovery).state;
  for (const [emotion, magnitude] of [['joy', 1], ['sadness', 1], ['fear', 1]]) {
    const after = step(mid, 0.44 * H, noRecovery, [{ kind: 'affect', emotion, magnitude }]).state;
    assert.ok(Math.abs(after.drift - mid.drift) < 1e-9, `${emotion} leaves drift unchanged at recovery=0`);
  }
});

test('mergeCoreConfig deep-merges nested rate records without wiping siblings', () => {
  const m = mergeCoreConfig(cfg, {
    friction: { rates: { textPerChar: 0.09 } },
    sleep: { fatigueRates: { mediaPerItem: 2 } },
  });
  assert.equal(m.friction.rates.textPerChar, 0.09, 'overridden field applied');
  assert.equal(m.friction.rates.voicePerChar, cfg.friction.rates.voicePerChar, 'sibling preserved');
  assert.equal(m.sleep.fatigueRates.mediaPerItem, 2, 'overridden sleep field applied');
  assert.equal(m.sleep.fatigueRates.textPerChar, cfg.sleep.fatigueRates.textPerChar, 'sleep sibling preserved');
  const p = mergeCoreConfig(cfg, { personality: { neuroticism: 1 } });
  assert.equal(p.personality.neuroticism, 1);
  assert.equal(p.personality.extraversion, cfg.personality.extraversion);
});

test('sanitizers clamp overrides into their declared domains', () => {
  assert.equal(sanitizeAffect({ moodRecovery: 99 }).moodRecovery, 2);
  assert.equal(sanitizeAffect({ moodRecovery: -3 }).moodRecovery, 0);
  assert.equal(sanitizeAffect({ driftGain: -1 }).driftGain, 0);
  assert.ok(sanitizeAffect({ driftGain: 99 }).driftGain <= 4);
  assert.equal(sanitizeAffect({ driftPerHour: -1 }).driftPerHour, 0);
  assert.ok(sanitizeAffect({ driftPerHour: 999 }).driftPerHour <= 10);
});

test('biphasic decay: fast phase decays strictly faster than slow phase', () => {
  assert.ok(cfg.affect.fastRatio < 1 && cfg.affect.slowRatio > 1, 'ratios bracket 1');
  const t0 = 0;
  const kicked = step(initialState(cfg, t0), t0, cfg, [{ kind: 'affect', emotion: 'joy', magnitude: 1 }]).state;
  const beta = logit(cfg.dynamics.joy.baseline);
  const dev0 = kicked.logits.joy - beta;
  const at1h = step(kicked, t0 + 1 * H, cfg).state.logits.joy - beta;
  const at12h = step(kicked, t0 + 12 * H, cfg).state.logits.joy - beta;
  assert.ok(dev0 > 0, 'pulse raised joy above baseline');
  assert.ok(dev0 > at1h && at1h > at12h && at12h >= 0,
    `monotone decay: ${dev0.toFixed(3)} > ${at1h.toFixed(3)} > ${at12h.toFixed(3)}`);
  assert.ok(at1h < dev0 * 0.5, `early drop is fast: 1h ${at1h.toFixed(3)} < 0.5·dev0 ${(dev0 * 0.5).toFixed(3)}`);
  const fastHalf = cfg.dynamics.joy.halfLifeHours * cfg.affect.fastRatio;
  assert.ok(fastHalf < cfg.dynamics.joy.halfLifeHours * cfg.affect.slowRatio);
});

test('reappraisal attenuates same-step impulses antecedently; no event leaves dynamics unchanged', () => {
  const t0 = 0;
  const base = initialState(cfg, t0);
  const pulse = { kind: 'affect', emotion: 'joy', magnitude: 1 };
  const plain = step(base, t0, cfg, [pulse]);
  const reappraised = step(base, t0, cfg, [pulse, { kind: 'reappraisal', strength: 0.6 }]);
  const beta = logit(cfg.dynamics.joy.baseline);
  assert.ok(reappraised.state.logits.joy - beta < plain.state.logits.joy - beta,
    'antecedent reappraisal lowers the encoded joy response');
  assert.ok(reappraised.state.logits.joy - beta > 0, 'partial reappraisal does not invert the sign');
  // Full reappraisal removes the impulse entirely → identical to no pulse.
  const full = step(base, t0, cfg, [pulse, { kind: 'reappraisal', strength: 1 }]);
  const none = step(base, t0, cfg, []);
  assert.ok(Math.abs(full.state.logits.joy - none.state.logits.joy) < 1e-9);
  // Two half-strength reappraisals compose as survivors (1−.5)(1−.5)=.25.
  const twice = step(base, t0, cfg, [pulse,
    { kind: 'reappraisal', strength: 0.5 }, { kind: 'reappraisal', strength: 0.5 }]);
  const onceQuarter = step(base, t0, cfg, [pulse, { kind: 'reappraisal', strength: 0.75 }]);
  assert.ok(Math.abs(twice.state.logits.joy - onceQuarter.state.logits.joy) < 1e-9);
  // Reappraisal alone writes no state of its own.
  const alone = step(base, t0, cfg, [{ kind: 'reappraisal', strength: 1 }]);
  assert.ok(Math.abs(alone.state.logits.joy - none.state.logits.joy) < 1e-9);
});

test('state sanitization stays complete and finite for malformed records', () => {
  const s = sanitizeState({ logits: { joy: NaN }, slow: null, S: 'x', drift: -99 }, cfg, 0);
  for (const id of EMOTION_IDS) {
    assert.ok(Number.isFinite(s.logits[id]) && Number.isFinite(s.slow[id]));
  }
  assert.ok(s.S >= cfg.sleep.floor && s.S <= cfg.sleep.ceiling);
  assert.ok(s.drift >= -1 && s.drift <= 0);
  assert.ok(Number.isFinite(s.affectAt) && Number.isFinite(s.driftAt));
});
