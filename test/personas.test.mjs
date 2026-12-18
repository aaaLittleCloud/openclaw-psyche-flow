import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERSONA_IDS, PERSONAS, parsePersona, readPersona, expandPersona, mergeDynamics, personaLine,
} from '../src/model/personas.ts';
import { EMOTION_IDS, sharesOf } from '../src/model/emotions.ts';
import { resolveConfig, resolveForAgent } from '../src/config.ts';

test('every persona is a complete, normalized, distinct preset', () => {
  assert.equal(PERSONA_IDS.length, 5);
  const signatures = new Set();
  for (const id of PERSONA_IDS) {
    const p = PERSONAS[id];
    assert.ok(p.label);
    assert.equal(EMOTION_IDS.length, Object.keys(p.dynamics).length);
    const total = EMOTION_IDS.reduce((s, k) => s + p.dynamics[k].baseline, 0);
    assert.ok(Math.abs(total - 1) < 1e-9, `${id} baselines sum to 1`);
    assert.ok(p.sleepinessCfg.circadianAmplitude >= 0);
    assert.ok(p.irritationCfg.halfLifeHours > 0);
    signatures.add(JSON.stringify([p.dynamics, p.sleepinessCfg, p.irritationCfg]));
  }
  assert.equal(signatures.size, 5, 'all five presets differ');
});

test('balanced persona equals the neutral flat baseline', () => {
  const p = PERSONAS.balanced;
  for (const id of EMOTION_IDS) assert.ok(Math.abs(p.dynamics[id].baseline - 0.125) < 1e-9);
  const shares = sharesOf(Object.fromEntries(EMOTION_IDS.map((id) => [id, Math.log(p.dynamics[id].baseline)])));
  for (const id of EMOTION_IDS) assert.ok(Math.abs(shares[id] - 0.125) < 1e-9);
});

test('persona ids parse strictly; unknown falls back to balanced', () => {
  assert.equal(readPersona('choleric'), 'choleric');
  assert.equal(readPersona('BOGUS'), undefined);
  assert.equal(parsePersona('BOGUS'), 'balanced');
  assert.match(personaLine('sanguine'), /Sanguine/);
  assert.match(personaLine(undefined), /custom/);
});

test('expandPersona applies the preset; explicit fields override it', () => {
  const expanded = expandPersona({ persona: 'choleric' });
  assert.equal(expanded.persona, 'choleric');
  assert.equal(expanded.dynamics.anger.baseline, PERSONAS.choleric.dynamics.anger.baseline);
  assert.equal(expanded.irritationCfg.mediaPerItem, PERSONAS.choleric.irritationCfg.mediaPerItem);

  const tuned = expandPersona({ persona: 'choleric', dynamics: { joy: { halfLifeHours: 12 } } });
  assert.equal(tuned.dynamics.joy.halfLifeHours, 12);
  assert.equal(tuned.dynamics.joy.baseline, PERSONAS.choleric.dynamics.joy.baseline, 'untouched fields keep persona value');
  assert.equal(tuned.dynamics.anger.baseline, PERSONAS.choleric.dynamics.anger.baseline);
});

test('mergeDynamics keeps persona fields for omitted emotions', () => {
  const out = mergeDynamics(PERSONAS.phlegmatic.dynamics, { fear: { baseline: 0.4 } });
  assert.equal(out.fear.baseline, 0.4);
  assert.equal(out.fear.halfLifeHours, PERSONAS.phlegmatic.dynamics.fear.halfLifeHours);
  assert.equal(out.trust.baseline, PERSONAS.phlegmatic.dynamics.trust.baseline);
});

test('resolveConfig expands a persona into all three groups and keeps the label', () => {
  const c = resolveConfig({ persona: 'melancholic' });
  assert.equal(c.persona, 'melancholic');
  assert.equal(c.dynamics.sadness.halfLifeHours, PERSONAS.melancholic.dynamics.sadness.halfLifeHours);
  assert.equal(c.sleepinessCfg.circadianAmplitude, PERSONAS.melancholic.sleepinessCfg.circadianAmplitude);
  assert.equal(c.irritationCfg.halfLifeHours, PERSONAS.melancholic.irritationCfg.halfLifeHours);
  assert.equal(resolveConfig({}).persona, null, 'no persona means custom defaults');
});

test('a config override can fine-tune a persona', () => {
  const c = resolveConfig({ persona: 'sanguine', dynamics: { joy: { baseline: 0.5 } } });
  assert.equal(c.persona, 'sanguine');
  const sum = EMOTION_IDS.reduce((s, id) => s + c.dynamics[id].baseline, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(c.dynamics.joy.baseline > PERSONAS.sanguine.dynamics.joy.baseline);
});

test('agent persona overrides global persona; agent tuning overrides agent persona', () => {
  const g = resolveConfig({ persona: 'sanguine', whitelist: ['main'] });
  const agent = resolveForAgent(g, { persona: 'choleric' });
  assert.equal(agent.persona, 'choleric');
  assert.equal(agent.dynamics.anger.baseline, PERSONAS.choleric.dynamics.anger.baseline);
  assert.equal(agent.dynamics.anger.baseline > g.dynamics.anger.baseline, true);

  const tuned = resolveForAgent(g, { persona: 'choleric', dynamics: { anger: { halfLifeHours: 20 } } });
  assert.equal(tuned.dynamics.anger.halfLifeHours, 20);
  assert.equal(tuned.dynamics.anger.baseline, PERSONAS.choleric.dynamics.anger.baseline);
});

test('an agent without persona inherits global persona parameters', () => {
  const g = resolveConfig({ persona: 'phlegmatic', whitelist: ['main'] });
  const agent = resolveForAgent(g, { voiceOutput: true });
  assert.equal(agent.persona, 'phlegmatic');
  assert.ok(Math.abs(agent.dynamics.trust.baseline - PERSONAS.phlegmatic.dynamics.trust.baseline) < 1e-9);
});
