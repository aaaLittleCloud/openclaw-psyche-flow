import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceProbability, voiceInstruction } from '../src/voice.ts';
import { DEFAULT_EMOTIONS } from '../src/emotions.ts';

const close = (a, b) => Math.abs(a - b) < 1e-9;

test('voiceProbability：基线情绪 + 清醒（困倦0）→ 线性加权 × 乘数下限 50', () => {
  // baseline: calm 0.8, joy 0.06, sadness 0.03, surprise 0.05, anger 0.02, fear 0.02, disgust 0.01, contempt 0.01
  const score =
    0.8 * 0.06 + 0.7 * 0.03 + 1.0 * 0.02 + 0.4 * 0.02 +
    0.9 * 0.05 + 0.1 * 0.01 + 0.3 * 0.01 + 0.5 * 0.8;
  assert.ok(close(score, 0.546));
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 0), Math.round(score * 50));
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 0), 27, '清醒且情绪平稳 → 27%');
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 100), 55, '困倦 100 → 55%');
});

test('voiceProbability：非常开心（joy=1）→ 清醒 40%、困倦 100 时 80%', () => {
  const joy = { calm: 0, joy: 1, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(joy, 0), 40);
  assert.equal(voiceProbability(joy, 100), 80);
});

test('voiceProbability：非常伤心（sadness=1）→ 清醒 35%、困倦 100 时 70%', () => {
  const sad = { calm: 0, joy: 0, sadness: 1, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(sad, 0), 35);
  assert.equal(voiceProbability(sad, 100), 70);
});

test('voiceProbability：非常愤怒（anger=1，权重最高）→ 清醒 50%、困倦 100 时 100%', () => {
  const anger = { calm: 0, joy: 0, sadness: 0, anger: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(anger, 0), 50);
  assert.equal(voiceProbability(anger, 100), 100);
});

test('voiceProbability：困倦映射——同一情绪下困倦越高百分比越高（最多翻倍）', () => {
  const mk = (joy) => ({ calm: 1 - joy, joy, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  const e = mk(0.5);
  assert.ok(voiceProbability(e, 0) < voiceProbability(e, 50));
  assert.ok(voiceProbability(e, 50) < voiceProbability(e, 100));
  // 困倦 100 = 困倦 0 的 2 倍（映射 50→100）；joy=0.6、calm=0.4 → score=0.68，×50=34、×100=68
  const e2 = mk(0.6);
  assert.equal(voiceProbability(e2, 100), voiceProbability(e2, 0) * 2);
});

test('voiceProbability：单调性——joy 越高百分比越大', () => {
  const mk = (joy) => ({ calm: 1 - joy, joy, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  assert.ok(voiceProbability(mk(0.2), 50) < voiceProbability(mk(0.5), 50));
  assert.ok(voiceProbability(mk(0.5), 50) < voiceProbability(mk(0.9), 50));
});

test('voiceProbability：返回 0..100 整数，不溢出', () => {
  const anger = { calm: 0, joy: 0, sadness: 0, anger: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  assert.equal(voiceProbability(anger, 100), 100);
  // 所有情绪都极大（归一化后各情绪均分），不会超过 100
  const mixed = { calm: 0, joy: 1, sadness: 1, anger: 1, fear: 1, disgust: 1, surprise: 1, contempt: 1 };
  const p = voiceProbability(mixed, 100);
  assert.ok(Number.isInteger(p) && p >= 0 && p <= 100);
});

test('voiceProbability：非法输入不 throw、返回 0..100 整数', () => {
  const a = voiceProbability(undefined, undefined);
  const b = voiceProbability(null, NaN);
  assert.ok(Number.isInteger(a) && a >= 0 && a <= 100);
  assert.ok(Number.isInteger(b) && b >= 0 && b <= 100);
});

test('voiceInstruction：按百分比分档，不体现情绪', () => {
  assert.match(voiceInstruction(0), /通常用文字回复/);
  assert.match(voiceInstruction(19), /通常用文字回复/);
  assert.match(voiceInstruction(20), /偶尔发语音/);
  assert.match(voiceInstruction(39), /偶尔发语音/);
  assert.match(voiceInstruction(40), /有时会发语音/);
  assert.match(voiceInstruction(59), /有时会发语音/);
  assert.match(voiceInstruction(60), /经常发语音/);
  assert.match(voiceInstruction(79), /经常发语音/);
  assert.match(voiceInstruction(80), /几乎总是发语音/);
  assert.match(voiceInstruction(100), /几乎总是发语音/);
});

test('voiceInstruction：输出包含概率百分比且不出现情绪词', () => {
  const text = voiceInstruction(55);
  assert.match(text, /发送语音消息的概率约为 55%/);
  for (const w of ['开心', '难过', '伤心', '愤怒', '恐惧', '愉悦', '悲伤']) {
    assert.doesNotMatch(text, new RegExp(w));
  }
});
