import test from 'node:test';
import assert from 'node:assert/strict';
import { extractOutputs, openClawAdapter, genericAdapter, countStickers, textOf } from '../src/adapters/outputs.ts';

test('textOf handles strings, arrays and nested content', () => {
  assert.equal(textOf('hello'), 'hello');
  assert.equal(textOf(['a', { text: 'b' }, ['c']]), 'abc');
  assert.equal(textOf({ nope: 1 }), '');
});

test('countStickers recognizes tool_use / toolCall with sticker in the name', () => {
  const content = [
    { type: 'tool_use', name: 'sticker' },
    { type: 'toolCall', name: 'sticker-send' },
    { type: 'tool_use', name: 'search' },
  ];
  assert.equal(countStickers(content), 2);
});

test('generic adapter bills typed text once', () => {
  const r = extractOutputs([{ role: 'assistant', content: 'hello world' }]);
  assert.equal(r.textLength, 11);
  assert.equal(r.voiceChars, 0);
});

test('OpenClaw adapter bills voice by spoken text, not also as text', () => {
  const r = extractOutputs([{
    role: 'assistant',
    content: [{ type: 'text', text: 'ignored duplicate' }],
    openclawDelivery: { audioAsVoice: true, tts: { text: 'spoken words' } },
  }]);
  assert.equal(r.voiceChars, 'spoken words'.length);
  assert.equal(r.textLength, 0);
});

test('a message with both sticker and media bills both independently', () => {
  const r = extractOutputs([{
    role: 'assistant',
    content: [{ type: 'tool_use', name: 'sticker' }],
    openclawDelivery: { mediaUrls: ['a.png', 'b.png'] },
  }]);
  assert.equal(r.stickerCount, 1);
  assert.equal(r.mediaCount, 2);
});

test('user messages are ignored', () => {
  const r = extractOutputs([{ role: 'user', content: 'hello' }]);
  assert.equal(r.textLength, 0);
});

test('custom adapter registry: only registered adapters run', () => {
  const custom = {
    name: 'custom',
    recognizes: (m) => m.role === 'assistant' && m.custom === true,
    extract: () => ({ textLength: 7, voiceChars: 0, stickerCount: 0, mediaCount: 0 }),
  };
  const r = extractOutputs([
    { role: 'assistant', custom: true, content: 'x' },
    { role: 'assistant', custom: false, content: 'y' },
  ], [custom]);
  assert.equal(r.textLength, 7);
});

test('adapted counts sum across messages', () => {
  const r = extractOutputs([
    { role: 'assistant', content: 'one' },
    { role: 'assistant', content: 'three' },
  ]);
  assert.equal(r.textLength, 8);
});
