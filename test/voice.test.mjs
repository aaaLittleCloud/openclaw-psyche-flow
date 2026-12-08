import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceProbability, voiceInstruction } from '../src/voice.ts';
import { DEFAULT_EMOTIONS } from '../src/emotions.ts';

const close = (a, b) => Math.abs(a - b) < 1e-9;

test('voiceProbability：基线情绪 + 清醒时概率接近 0（无常数项）', () => {
  // baseline: calm 0.8, joy 0.06, sadness 0.03
  const p = voiceProbability(DEFAULT_EMOTIONS(), 0);
  const expected = 0.8 * 0.06 ** 2 + 0.7 * 0.03 ** 2;
  assert.ok(close(p, expected));
  assert.ok(p < 0.01, '基线应接近 0');
});

test('voiceProbability：非常开心 → 0.8·1² = 0.8', () => {
  const joy = { calm: 0, joy: 1, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.ok(close(voiceProbability(joy, 0), 0.8));
});

test('voiceProbability：非常伤心 → 0.7·1² = 0.7', () => {
  const sad = { calm: 0, joy: 0, sadness: 1, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.ok(close(voiceProbability(sad, 0), 0.7));
});

test('voiceProbability：非常困（100）→ 0.7·1² = 0.7', () => {
  assert.ok(close(voiceProbability(DEFAULT_EMOTIONS(), 100), 0.7 * 1 ** 2 + 0.8 * 0.06 ** 2 + 0.7 * 0.03 ** 2));
});

test('voiceProbability：单调性——joy 越高概率越大', () => {
  const mk = (joy) => ({ calm: 1 - joy, joy, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  assert.ok(voiceProbability(mk(0.2), 0) < voiceProbability(mk(0.5), 0));
  assert.ok(voiceProbability(mk(0.5), 0) < voiceProbability(mk(0.9), 0));
});

test('voiceProbability：叠加溢出 clamp 到 1', () => {
  const all = { calm: 0, joy: 1, sadness: 1, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(all, 100), 1);
});

test('voiceProbability：非法输入不 throw、返回有限数', () => {
  assert.ok(Number.isFinite(voiceProbability(undefined, undefined)));
  assert.ok(Number.isFinite(voiceProbability(null, NaN)));
  assert.equal(voiceProbability({}, 'x'), voiceProbability({}, 0));
});

test('voiceInstruction：包含概率与倾向，非常开心时点名心情', () => {
  const joy = { calm: 0, joy: 1, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  const text = voiceInstruction(joy, 0);
  assert.match(text, /发送语音消息的概率约为 80%/);
  assert.match(text, /心情很好/);
});

test('voiceInstruction：很困时点名困倦倾向', () => {
  const text = voiceInstruction(DEFAULT_EMOTIONS(), 100);
  assert.match(text, /比较困/);
});

test('voiceInstruction：低概率时说明通常用文字', () => {
  const text = voiceInstruction(DEFAULT_EMOTIONS(), 0);
  assert.match(text, /通常用文字/);
});
