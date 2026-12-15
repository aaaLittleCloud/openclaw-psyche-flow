import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLog, noopLog } from '../src/log.ts';
import { AgentStateStore } from '../src/state-store.ts';
import { TemplateStore, ScheduleStore } from '../src/template.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultAgentState } from '../src/state.ts';

const LEVELS = ['debug', 'info', 'warn', 'error'];

function spyLogger() {
  const calls = [];
  const log = {};
  for (const level of LEVELS) log[level] = (m) => calls.push({ level, message: m });
  return { log, calls };
}

test('createLog: forwards each level to the matching sink method with a unified prefix', () => {
  const { log: sink, calls } = spyLogger();
  const log = createLog(sink);
  log.debug('d');
  log.info('i');
  log.warn('w');
  log.error('e');
  assert.deepEqual(calls, [
    { level: 'debug', message: 'psyche-flow: d' },
    { level: 'info', message: 'psyche-flow: i' },
    { level: 'warn', message: 'psyche-flow: w' },
    { level: 'error', message: 'psyche-flow: e' },
  ]);
});

test('createLog: a throwing sink and a missing sink never propagate', () => {
  const throwing = createLog({
    warn: () => { throw new Error('host logger down'); },
    error: () => { throw new Error('host logger down'); },
  });
  assert.doesNotThrow(() => {
    throwing.warn('x');
    throwing.error('y');
    throwing.debug('z');
    throwing.info('i');
  });
  assert.doesNotThrow(() => {
    noopLog.error('silent');
    createLog().warn('silent');
  });
});

test('AgentStateStore: lookup failure warns (default fallback), persist failure errors', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { log, calls } = spyLogger();
  const backend = {
    lookup: async () => { throw new Error('read down'); },
    register: async () => { throw new Error('write down'); },
    registerIfAbsent: async () => true,
  };
  const store = new AgentStateStore(backend, () => cfg, 100, log);
  const state = await store.get('main');
  assert.equal(state.agentId, 'main', 'read failure still returns a usable default state');
  await store.set('main', defaultAgentState('main', cfg));
  await store.flush('main', 500);
  assert.ok(calls.some((c) => c.level === 'warn' && /state lookup failed/.test(c.message)));
  assert.ok(calls.some((c) => c.level === 'error' && /state persist failed/.test(c.message)));
});

test('TemplateStore: load failure warns (null fallback), persist failure errors', async () => {
  const { log, calls } = spyLogger();
  const backend = {
    lookup: async () => { throw new Error('read down'); },
    register: async () => { throw new Error('write down'); },
    registerIfAbsent: async () => true,
  };
  const store = new TemplateStore(backend, 'config:template', log);
  assert.equal(await store.load(), null);
  await store.save({ version: 1 });
  assert.ok(calls.some((c) => c.level === 'warn' && /template load failed/.test(c.message)));
  assert.ok(calls.some((c) => c.level === 'error' && /template persist failed/.test(c.message)));
});

test('ScheduleStore: load failure warns (null fallback), persist failure errors', async () => {
  const { log, calls } = spyLogger();
  const backend = {
    lookup: async () => { throw new Error('read down'); },
    register: async () => { throw new Error('write down'); },
    registerIfAbsent: async () => true,
  };
  const store = new ScheduleStore(backend, 'config:schedule', log);
  assert.equal(await store.load(), null);
  await store.save({ version: 1, items: [] });
  assert.ok(calls.some((c) => c.level === 'warn' && /schedule load failed/.test(c.message)));
  assert.ok(calls.some((c) => c.level === 'error' && /schedule persist failed/.test(c.message)));
});

test('standalone stores stay silent without an injected logger (no console fallback)', async () => {
  const backend = {
    lookup: async () => { throw new Error('read down'); },
    register: async () => { throw new Error('write down'); },
    registerIfAbsent: async () => true,
  };
  const store = new TemplateStore(backend);
  assert.equal(await store.load(), null);
  await assert.doesNotReject(store.save({ version: 1 }));
});
