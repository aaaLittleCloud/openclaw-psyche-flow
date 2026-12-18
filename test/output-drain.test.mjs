import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractTurnOutputs } from '../index.ts';

test('extractTurnOutputs: typed text is billed as text only', () => {
  const out = extractTurnOutputs([
    { role: 'user', content: [{ type: 'text', text: 'ignored' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
  ]);
  assert.deepEqual(out, { textLength: 5, voiceChars: 0, stickerCount: 0, mediaCount: 0 });
});

test('extractTurnOutputs: voice text is billed as voice, never also as typed text', () => {
  const voiceNote = extractTurnOutputs([{
    role: 'assistant',
    content: [{ type: 'text', text: 'spoken words' }],
    openclawDelivery: { audioAsVoice: true },
  }]);
  assert.deepEqual(voiceNote, { textLength: 0, voiceChars: 12, stickerCount: 0, mediaCount: 0 });

  const tts = extractTurnOutputs([{
    role: 'assistant',
    content: [{ type: 'text', text: 'visible text' }],
    openclawDelivery: { tts: { tagged: true, text: 'abc de' } },
  }]);
  assert.deepEqual(tts, { textLength: 0, voiceChars: 6, stickerCount: 0, mediaCount: 0 });
});

test('extractTurnOutputs: stickers count as items; search/upload helpers do not', () => {
  const out = extractTurnOutputs([{
    role: 'assistant',
    content: [
      { type: 'text', text: 'hi' },
      { type: 'toolCall', id: '1', name: 'sticker', arguments: {} },
      { type: 'toolCall', id: '2', name: 'sticker-search', arguments: {} },
      { type: 'toolCall', id: '3', name: 'sticker-upload', arguments: {} },
    ],
  }]);
  assert.deepEqual(out, { textLength: 2, voiceChars: 0, stickerCount: 1, mediaCount: 0 });
});

test('extractTurnOutputs: other media are per item, excluding voice/sticker messages', () => {
  const out = extractTurnOutputs([
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'see attached' }],
      openclawDelivery: { mediaUrls: ['a.png', 'b.pdf'] },
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'voice' }],
      openclawDelivery: { audioAsVoice: true, mediaUrls: ['voice.ogg'] },
    },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: '4', name: 'sticker', arguments: {} }],
      openclawDelivery: { mediaUrls: ['sticker.webp'] },
    },
  ]);
  assert.deepEqual(out, { textLength: 12, voiceChars: 5, stickerCount: 1, mediaCount: 2 });
});
