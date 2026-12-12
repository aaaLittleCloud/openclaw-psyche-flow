import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMOTION_IDS, EMOTION_NAMES, DEFAULT_EMOTIONS, sanitizeEmotionConfig,
  advanceEmotions, normalizeEmotions, applyEmotionDeltas, topEmotions,
  blendToward, parseConfidence, baselineEmotions,
} from '../src/emotions.ts';

const H = 3600e3;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

const BASELINE = {
  calm: 0.80, joy: 0.06, surprise: 0.05, sadness: 0.03,
  anger: 0.02, fear: 0.02, disgust: 0.01, contempt: 0.01,
};
const DEFAULT_CATS = sanitizeEmotionConfig(null).categories;
const sum = (v) => Object.values(v).reduce((a, b) => a + b, 0);

test('EMOTION_IDS / EMOTION_NAMES / DEFAULT_EMOTIONS：8 类、基线分布、和为 1', () => {
  assert.deepEqual(EMOTION_IDS, ['joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt']);
  assert.equal(EMOTION_NAMES.joy, '愉悦');
  assert.equal(EMOTION_NAMES.calm, '平静');
  const d = DEFAULT_EMOTIONS();
  assert.deepEqual(d, BASELINE);
  assert.ok(Math.abs(sum(d) - 1) < 1e-12);
  // 每次返回新对象
  assert.notStrictEqual(DEFAULT_EMOTIONS(), DEFAULT_EMOTIONS());
});

test('sanitizeEmotionConfig：缺省/非对象 → §2 完整默认', () => {
  const out = sanitizeEmotionConfig(null);
  assert.equal(out.updateEnabled, true);
  assert.equal(out.blend, 0.6);
  assert.equal(out.debounceMinutes, 2);
  assert.equal(out.timeoutMs, 8000);
  assert.deepEqual(out.categories, [
    { id: 'joy', name: '愉悦', halfLifeHours: 4, baseline: 0.06 },
    { id: 'sadness', name: '悲伤', halfLifeHours: 6, baseline: 0.03 },
    { id: 'anger', name: '愤怒', halfLifeHours: 1.5, baseline: 0.02 },
    { id: 'calm', name: '平静', halfLifeHours: null, baseline: 0.8 },
    { id: 'fear', name: '恐惧', halfLifeHours: 2, baseline: 0.02 },
    { id: 'disgust', name: '厌恶', halfLifeHours: 3, baseline: 0.01 },
    { id: 'surprise', name: '惊讶', halfLifeHours: 0.5, baseline: 0.05 },
    { id: 'contempt', name: '轻蔑', halfLifeHours: 4, baseline: 0.01 },
  ]);
});

test('sanitizeEmotionConfig：数值钳制与 categories 部分覆盖（calm 恒 null）', () => {
  const out = sanitizeEmotionConfig({
    blend: 9, updateEnabled: 'x', debounceMinutes: 0, timeoutMs: 1,
    categories: [
      { id: 'joy', baseline: 5, halfLifeHours: 0 },
      { id: 'calm', halfLifeHours: 9, name: '安宁' },
      { id: 'xxx', baseline: 1 },
      null,
    ],
  });
  assert.equal(out.blend, 1);
  assert.equal(out.updateEnabled, true);
  assert.equal(out.debounceMinutes, 0.05); // 下限放宽到 0.05（0 被钳）
  assert.equal(out.timeoutMs, 1000);
  assert.equal(out.categories.length, 8);
  const joy = out.categories.find((c) => c.id === 'joy');
  assert.equal(joy.baseline, 1);
  assert.equal(joy.halfLifeHours, 0.1);
  const calm = out.categories.find((c) => c.id === 'calm');
  assert.equal(calm.halfLifeHours, null);
  assert.equal(calm.name, '安宁');
  assert.equal(calm.baseline, 0.8); // 未提供 → 默认
  // 未知 id 丢弃、缺失 id 补默认
  assert.equal(out.categories.some((c) => c.id === 'xxx'), false);
  assert.equal(out.categories.find((c) => c.id === 'anger').baseline, 0.02);
});

test('sanitizeEmotionConfig：debounceMinutes 下限 0.05（测试模式亚分钟 debounce）', () => {
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 0.05 }).debounceMinutes, 0.05);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 0.01 }).debounceMinutes, 0.05);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 100000 }).debounceMinutes, 1440);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 2.5 }).debounceMinutes, 2.5);
  assert.equal(sanitizeEmotionConfig({ debounceMinutes: 'x' }).debounceMinutes, 2);
  assert.equal(sanitizeEmotionConfig(null).debounceMinutes, 2);
});

test('sanitizeEmotionConfig：minConfidence 0..100 默认 50', () => {
  assert.equal(sanitizeEmotionConfig(null).minConfidence, 50);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 0 }).minConfidence, 0);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 50 }).minConfidence, 50);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 100 }).minConfidence, 100);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 101 }).minConfidence, 100);
  assert.equal(sanitizeEmotionConfig({ minConfidence: -5 }).minConfidence, 0);
  assert.equal(sanitizeEmotionConfig({ minConfidence: 'x' }).minConfidence, 50);
});

test('sanitizeEmotionConfig：minTurns 1..50 默认 3', () => {
  assert.equal(sanitizeEmotionConfig(null).minTurns, 3);
  assert.equal(sanitizeEmotionConfig({ minTurns: 1 }).minTurns, 1);
  assert.equal(sanitizeEmotionConfig({ minTurns: 50 }).minTurns, 50);
  assert.equal(sanitizeEmotionConfig({ minTurns: 0 }).minTurns, 1);
  assert.equal(sanitizeEmotionConfig({ minTurns: 100 }).minTurns, 50);
  assert.equal(sanitizeEmotionConfig({ minTurns: 'x' }).minTurns, 3);
  assert.equal(sanitizeEmotionConfig({ minTurns: 2.6 }).minTurns, 3);
});

test('parseConfidence：0..100 clamp、非法回 0', () => {
  assert.equal(parseConfidence(0), 0);
  assert.equal(parseConfidence(50), 50);
  assert.equal(parseConfidence(100), 100);
  assert.equal(parseConfidence(101), 100);
  assert.equal(parseConfidence(-3), 0);
  assert.equal(parseConfidence(12.7), 12.7);
  assert.equal(parseConfidence('60'), 60);
  assert.equal(parseConfidence('x'), 0);
  assert.equal(parseConfidence(null), 0);
  assert.equal(parseConfidence(undefined), 0);
  assert.equal(parseConfidence(NaN), 0);
  assert.equal(parseConfidence(Infinity), 0);
});

test('advanceEmotions：半衰期衰减公式（Δt=τ 时与基线的差减半）', () => {
  const values = { ...DEFAULT_EMOTIONS(), surprise: 0.50 };
  const r = advanceEmotions(DEFAULT_CATS, values, T0, T0 + 0.5 * H);
  assert.ok(Math.abs(r.values.surprise - 0.275) < 1e-9);
  assert.equal(r.updatedAt, T0 + 0.5 * H);
  assert.ok(Math.abs(sum(r.values) - 1) < 1e-9);
  const r2 = advanceEmotions(DEFAULT_CATS, r.values, r.updatedAt, r.updatedAt + 0.5 * H);
  assert.ok(Math.abs(r2.values.surprise - 0.1625) < 1e-9);
  const r3 = advanceEmotions(DEFAULT_CATS, values, T0, T0 + 100 * 24 * H);
  assert.ok(Math.abs(r3.values.surprise - 0.05) < 1e-9);
  assert.ok(Math.abs(sum(r3.values) - 1) < 1e-9);
});

test('advanceEmotions：平静 = 余量再归一、缺失值按基线、now≤updatedAt 不衰减', () => {
  const values = { ...DEFAULT_EMOTIONS(), calm: 0.2, anger: 0.5 };
  const r = advanceEmotions(DEFAULT_CATS, values, T0, T0);
  assert.ok(Math.abs(r.values.calm - 0.32) < 1e-9);
  assert.ok(Math.abs(r.values.anger - 0.5) < 1e-9);
  assert.ok(Math.abs(sum(r.values) - 1) < 1e-9);
  const r2 = advanceEmotions(DEFAULT_CATS, null, T0, T0 + 1 * H);
  assert.ok(Math.abs(r2.values.calm - 0.8) < 1e-9);
  assert.ok(Math.abs(sum(r2.values) - 1) < 1e-9);
  const r3 = advanceEmotions(DEFAULT_CATS, { ...DEFAULT_EMOTIONS(), surprise: 0.5 }, T0 + 10 * H, T0);
  assert.equal(r3.updatedAt, T0);
  assert.ok(Math.abs(r3.values.surprise - 0.5) < 1e-9);
});

test('normalizeEmotions：和恒 1、全 0 → 基线、负值 clamp 0、缺失按 0', () => {
  const out = normalizeEmotions({ joy: 2, calm: 0 });
  assert.equal(out.joy, 1);
  assert.equal(out.calm, 0);
  assert.deepEqual(normalizeEmotions(null), BASELINE);
  assert.deepEqual(normalizeEmotions({}), BASELINE);
  assert.deepEqual(normalizeEmotions({ joy: -5, calm: 1 }), {
    joy: 0, sadness: 0, anger: 0, calm: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0,
  });
  const part = normalizeEmotions({ joy: 1, sadness: 1 });
  assert.equal(part.joy, 0.5);
  assert.equal(part.sadness, 0.5);
  assert.equal(part.calm, 0);
  assert.ok(Math.abs(sum(part) - 1) < 1e-12);
});

test('applyEmotionDeltas：叠加后 clamp≥0 再归一（事件效果）', () => {
  const out = applyEmotionDeltas(DEFAULT_EMOTIONS(), { joy: 0.2, calm: -0.2 });
  assert.ok(Math.abs(out.joy - 0.26) < 1e-9);
  assert.ok(Math.abs(out.calm - 0.6) < 1e-9);
  assert.ok(Math.abs(sum(out) - 1) < 1e-9);
  const out2 = applyEmotionDeltas(DEFAULT_EMOTIONS(), { calm: -9, joy: 'x' });
  assert.ok(Object.values(out2).every((v) => v >= 0));
  assert.ok(Math.abs(sum(out2) - 1) < 1e-9);
  const out3 = applyEmotionDeltas({}, { joy: 0.1 });
  assert.ok(Math.abs(out3.joy - 0.16 / 1.1) < 1e-9);
});

test('topEmotions：降序、整数百分比、n 限制', () => {
  const top = topEmotions(DEFAULT_EMOTIONS(), 3);
  assert.deepEqual(top, [
    { id: 'calm', name: '平静', percent: 80 },
    { id: 'joy', name: '愉悦', percent: 6 },
    { id: 'surprise', name: '惊讶', percent: 5 },
  ]);
  assert.equal(topEmotions(DEFAULT_EMOTIONS(), 1).length, 1);
  assert.equal(topEmotions(DEFAULT_EMOTIONS(), 8).length, 8);
  assert.deepEqual(topEmotions(null), top);
});

test('topEmotions：自定义 name 覆盖显示名，id 仍是英文 id', () => {
  const top = topEmotions(DEFAULT_EMOTIONS(), 2, { calm: '平静·自定义', joy: '开心' });
  assert.deepEqual(top, [
    { id: 'calm', name: '平静·自定义', percent: 80 },
    { id: 'joy', name: '开心', percent: 6 },
  ]);
  // 未覆盖的 id 回退默认名
  const partial = topEmotions(DEFAULT_EMOTIONS(), 1, {});
  assert.deepEqual(partial, [{ id: 'calm', name: '平静', percent: 80 }]);
});

test('blendToward：rate 0/1/0.5 数值、rate 钳制、target 缺键保持、输出归一', () => {
  const target = { calm: 0.55, joy: 0.08, anger: 0.08, fear: 0.10, surprise: 0.06, sadness: 0.05, disgust: 0.04, contempt: 0.04 };
  const r0 = blendToward(DEFAULT_EMOTIONS(), target, 0);
  assert.ok(Math.abs(r0.calm - 0.8) < 1e-9);
  const r1 = blendToward(DEFAULT_EMOTIONS(), target, 1);
  assert.ok(Math.abs(r1.calm - 0.55) < 1e-9);
  assert.ok(Math.abs(r1.joy - 0.08) < 1e-9);
  assert.ok(Math.abs(sum(r1) - 1) < 1e-9);
  const r5 = blendToward(DEFAULT_EMOTIONS(), target, 0.5);
  assert.ok(Math.abs(r5.calm - 0.675) < 1e-9);
  assert.ok(Math.abs(r5.joy - 0.07) < 1e-9);
  assert.ok(Math.abs(sum(r5) - 1) < 1e-9);
  assert.deepEqual(blendToward(DEFAULT_EMOTIONS(), target, 5), r1);
  assert.deepEqual(blendToward(DEFAULT_EMOTIONS(), target, -3), r0);
  assert.deepEqual(blendToward(DEFAULT_EMOTIONS(), target, 'x'), r0);
  const partial = blendToward(DEFAULT_EMOTIONS(), { joy: 1 }, 0.5);
  assert.ok(Math.abs(partial.joy - 0.53 / 1.47) < 1e-9);
  assert.ok(Math.abs(partial.calm - 0.8 / 1.47) < 1e-9);
  assert.ok(Math.abs(sum(partial) - 1) < 1e-9);
  assert.deepEqual(blendToward(DEFAULT_EMOTIONS(), null, 0.9), r0);
});

test('normalizeEmotions / applyEmotionDeltas：输出仅含 EMOTION_IDS 8 键（多余键剥离）', () => {
  const n = normalizeEmotions({ joy: 0.5, calm: 0.5, junk: 99 });
  assert.deepEqual(Object.keys(n).sort(), [...EMOTION_IDS].sort());
  assert.equal(n.junk, undefined);
  assert.ok(Math.abs(sum(n) - 1) < 1e-12);
  const a = applyEmotionDeltas({ joy: 0.5, calm: 0.5, extra: 1 }, { joy: 0.1, bogus: 5 });
  assert.deepEqual(Object.keys(a).sort(), [...EMOTION_IDS].sort());
  assert.equal(a.bogus, undefined);
  assert.equal(a.extra, undefined);
  assert.ok(Math.abs(sum(a) - 1) < 1e-9);
});

test('baselineEmotions：默认类别 → DEFAULT_EMOTIONS；自定义 baseline 改变初始分布且和恒 1', () => {
  assert.deepEqual(baselineEmotions(null), DEFAULT_EMOTIONS());
  assert.deepEqual(baselineEmotions(DEFAULT_CATS), DEFAULT_EMOTIONS());
  const out = baselineEmotions([{ id: 'joy', baseline: 0.5, halfLifeHours: 4 }]);
  assert.ok(Math.abs(sum(out) - 1) < 1e-9, '归一化和恒 1');
  assert.ok(out.joy > 0.3, '自定义 joy baseline 应显著抬高初始 joy 占比');
  assert.ok(out.calm < 0.8, 'calm 占比应被 joy 稀释');
});
