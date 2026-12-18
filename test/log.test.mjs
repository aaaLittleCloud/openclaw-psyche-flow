import test from 'node:test';
import assert from 'node:assert/strict';
import { createLog, noopLog } from '../src/log.ts';

test('createLog prefixes every level and forwards to the matching sink method', () => {
  const calls = [];
  const sink = {
    debug: (m) => calls.push(['debug', m]),
    info: (m) => calls.push(['info', m]),
    warn: (m) => calls.push(['warn', m]),
    error: (m) => calls.push(['error', m]),
  };
  const log = createLog(sink);
  log.debug('d');
  log.info('i');
  log.warn('w');
  log.error('e');
  assert.deepEqual(calls, [
    ['debug', 'psyche-flow: d'],
    ['info', 'psyche-flow: i'],
    ['warn', 'psyche-flow: w'],
    ['error', 'psyche-flow: e'],
  ]);
});

test('createLog tolerates missing levels and a throwing sink', () => {
  const log = createLog({
    warn: () => { throw new Error('sink down'); },
  });
  assert.doesNotThrow(() => {
    log.debug('none');
    log.info('none');
    log.warn('boom');
    log.error('none');
  });
});

test('noopLog exposes all four levels without output', () => {
  for (const level of ['debug', 'info', 'warn', 'error']) {
    assert.equal(typeof noopLog[level], 'function');
    assert.doesNotThrow(() => noopLog[level]('quiet'));
  }
});
