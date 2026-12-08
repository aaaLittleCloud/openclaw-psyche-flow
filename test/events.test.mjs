import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCron, cronMatches, sanitizeEvents, validateEventGroups,
  rollDailyEvents, expireEvents, activeEvents, forceRoll, previewEvents,
  DEFAULT_EVENT_VALUES,
} from '../src/events.ts';
import { defaultAgentState } from '../src/state.ts';
import { DEFAULT_EMOTIONS } from '../src/emotions.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-01 是周二；CST = UTC+8
const NINE_AM = Date.UTC(2026, 11, 1, 1, 0, 0); // 2026-12-01 09:00 CST
const NOON = Date.UTC(2026, 11, 1, 4, 0, 0); // 2026-12-01 12:00 CST
const DAY = 86400e3;

const ALL_MIN = Array.from({ length: 60 }, (_, i) => i);
const STEP5_MIN = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const ALL_HOURS = Array.from({ length: 24 }, (_, i) => i);
const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
const ALL_DATES = Array.from({ length: 31 }, (_, i) => i + 1);
const ALL_MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

const baseState = () => defaultAgentState('ev-test');
const sum = (v) => Object.values(v).reduce((a, b) => a + b, 0);

test('parseCron：*、单值、列表、范围、步进、去重排序', () => {
  assert.deepEqual(parseCron('* * * * *'), [ALL_MIN, ALL_HOURS, ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9 * * *'), [[0], [9], ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 20 1,3,5 * *'), [[0], [20], [1, 3, 5], ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9-17 * * *'), [[0], Array.from({ length: 9 }, (_, i) => i + 9), ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('*/5 * * * *'), [STEP5_MIN, ALL_HOURS, ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9-17/4 * * *'), [[0], [9, 13, 17], ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('5,1,5 9 * * *'), [[1, 5], [9], ALL_WEEKDAYS, ALL_DATES, ALL_MONTHS]);
  assert.deepEqual(parseCron('0 9 * * 1-5'), [[0], [9], ALL_WEEKDAYS, ALL_DATES, [1, 2, 3, 4, 5]]);
});

test('parseCron：非法语法 → null', () => {
  for (const bad of [
    'x 9 * * *', '60 9 * * *', '0 24 * * *', '0 9 * 32 *', '0 9 * * 0',
    '0 9 * * * extra', '0 9 * *', '', '   ', 42, null, undefined,
    '0 9 * * 1-5/0', '*/0 * * * *', '0 9 * * 13-', '0 9 * * ,5', '0-9- * * * *',
  ]) {
    assert.equal(parseCron(bad), null, `应拒绝: ${JSON.stringify(bad)}`);
  }
});

test('parseCron：星期 与（日期/月份）互斥——两侧只能设一侧', () => {
  assert.notEqual(parseCron('0 9 1-5 * *'), null);
  assert.notEqual(parseCron('0 9 * 15 12'), null);
  assert.notEqual(parseCron('0 9 * 1,15 6-8'), null);
  assert.equal(parseCron('0 9 1-5 15 *'), null);
  assert.equal(parseCron('0 9 1-5 * 12'), null);
  assert.equal(parseCron('0 9 1-5 15 12'), null);
});

test('sanitizeEvents：互斥非法 cron 回退 * * * * *', () => {
  const out = sanitizeEvents([{ id: 'a', cron: '0 9 1-5 15 12' }]);
  assert.equal(out[0].cron, '* * * * *');
});

test('cronMatches：字段 AND 语义、星期 1=周一、跨分钟边界、非法回 false', () => {
  assert.equal(cronMatches('0 9 * * *', NINE_AM, TZ), true);
  assert.equal(cronMatches('0 9 * * *', NINE_AM + 59e3, TZ), true);
  assert.equal(cronMatches('0 9 * * *', NINE_AM + 60e3, TZ), false);
  assert.equal(cronMatches('30 9 1-5 * *', Date.UTC(2026, 11, 1, 1, 30, 0), TZ), true);
  assert.equal(cronMatches('30 9 1-5 * *', Date.UTC(2026, 11, 5, 1, 30, 0), TZ), false);
  assert.equal(cronMatches('0 12 1 * *', Date.UTC(2026, 11, 7, 4, 0, 0), TZ), true);
  assert.equal(cronMatches('0 12 1 * *', Date.UTC(2026, 11, 6, 4, 0, 0), TZ), false);
  assert.equal(cronMatches('0 9 * 15 12', Date.UTC(2026, 11, 15, 1, 0, 0), TZ), true);
  assert.equal(cronMatches('0 9 * 15 12', Date.UTC(2026, 11, 14, 1, 0, 0), TZ), false);
  assert.equal(cronMatches('*/30 * * * *', NINE_AM, TZ), true);
  assert.equal(cronMatches('*/30 * * * *', NINE_AM + 15 * 60e3, TZ), false);
  assert.equal(cronMatches('banana', NINE_AM, TZ), false);
});

test('sanitizeEvents：cron/probability 默认、非法回退', () => {
  const out = sanitizeEvents([
    { id: 'a' },
    { id: 'b', probability: 0.3 },
    { id: 'c', cron: undefined },
    { id: 'd', cron: 'banana' },
    { id: 'e', cron: 42 },
    { id: 'f', cron: '0 7 * * *', probability: 0.6 },
    { id: 'g', probability: 5 },
    { id: 'h', cron: '0 7 * * *' },
  ]);
  const byId = Object.fromEntries(out.map((e) => [e.id, e]));
  assert.equal(byId.a.cron, '0 9 * * *');
  assert.equal(byId.a.probability, 0.5);
  assert.equal(byId.b.probability, 0.3);
  assert.equal(byId.c.cron, '0 9 * * *');
  assert.equal(byId.c.probability, 0.5);
  assert.equal(byId.d.cron, '* * * * *');
  assert.equal(byId.d.probability, 0.5);
  assert.equal(byId.e.cron, '* * * * *');
  assert.equal(byId.f.cron, '0 7 * * *');
  assert.equal(byId.f.probability, 0.6);
  assert.equal(byId.g.probability, 1);
  assert.equal(byId.h.cron, '0 7 * * *');
  assert.equal(byId.h.probability, 0.5);
  const explicit = sanitizeEvents([{ id: 'i', cron: '0 7 * * *', probability: 0.6 }]);
  assert.equal(explicit[0].probability, 0.6);
});

test('sanitizeEvents/validateEventGroups：probability 为 null 时走缺省 0.5，而非 Number(null)=0', () => {
  const out = sanitizeEvents([
    { id: 'a', probability: null },
    { id: 'b', probability: undefined },
  ]);
  assert.equal(out[0].probability, 0.5);
  assert.equal(out[1].probability, 0.5);
  // 两个 null → 各 0.5，组概率和 = 1.0，合规。
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: null },
    { id: 'b', exclusiveGroup: 'g', probability: null },
  ]), null);
  // null(0.5) + 0.8 = 1.3 > 1 → 拒绝。
  const bad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: null },
    { id: 'b', exclusiveGroup: 'g', probability: 0.8 },
  ]);
  assert.equal(bad.ok, false);
});

test('sanitizeEvents：互斥组概率和 >1 → 按比例缩放到 1（确定性）', () => {
  const raw = [
    { id: 'a', exclusiveGroup: 'g', probability: 0.8 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.5 },
    { id: 'c', exclusiveGroup: '', probability: 1 },
  ];
  const out = sanitizeEvents(raw);
  const a = out.find((e) => e.id === 'a');
  const b = out.find((e) => e.id === 'b');
  assert.ok(Math.abs(a.probability - 0.8 / 1.3) < 1e-9);
  assert.ok(Math.abs(b.probability - 0.5 / 1.3) < 1e-9);
  assert.ok(Math.abs(a.probability + b.probability - 1) < 1e-9);
  assert.equal(out.find((e) => e.id === 'c').probability, 1);
  const out2 = sanitizeEvents(raw);
  assert.deepEqual(out2, out);
  const ok = sanitizeEvents([
    { id: 'x', exclusiveGroup: 'h', probability: 0.6 },
    { id: 'y', exclusiveGroup: 'h', probability: 0.4 },
  ]);
  assert.equal(ok.find((e) => e.id === 'x').probability, 0.6);
  assert.equal(ok.find((e) => e.id === 'y').probability, 0.4);
});

test('validateEventGroups：合规 → null、超 1 → 错误、多组/空组/容差/缺省 0.5', () => {
  assert.equal(validateEventGroups(null), null);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.4 },
  ]), null);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: '', probability: 1 },
    { id: 'b', exclusiveGroup: '', probability: 1 },
  ]), null);
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.4000000005 },
  ]), null);
  const bad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.8 },
    { id: 'b', exclusiveGroup: 'g', probability: 0.5 },
  ]);
  assert.deepEqual(bad, { ok: false, error: '互斥组「g」的概率总和 1.3 超过 1' });
  const multi = validateEventGroups([
    { id: 'x1', exclusiveGroup: 'x', probability: 0.5 },
    { id: 'x2', exclusiveGroup: 'x', probability: 0.5 },
    { id: 'y1', exclusiveGroup: 'y', probability: 0.9 },
    { id: 'y2', exclusiveGroup: 'y', probability: 0.9 },
  ]);
  assert.deepEqual(multi, { ok: false, error: '互斥组「y」的概率总和 1.8 超过 1' });
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', probability: 0.9 },
    { id: 'b', exclusiveGroup: 'g' },
  ]).ok, false);
  assert.equal(validateEventGroups([
    { exclusiveGroup: 'g', probability: 0.8 },
    { exclusiveGroup: 'g', probability: 0.8 },
  ]), null);
});

test('sanitizeEvents：DEFAULT_EVENT_VALUES 默认值（cooldownDays 1、durationMinutes 60）+ name/text 截断', () => {
  assert.deepEqual(DEFAULT_EVENT_VALUES, { cooldownDays: 1, durationMinutes: 60 });
  const out = sanitizeEvents([{ id: 'a', name: '名'.repeat(60), text: '文'.repeat(250) }]);
  assert.equal(out[0].cooldownDays, 1);
  assert.equal(out[0].durationMinutes, 60);
  assert.equal(out[0].name, '名'.repeat(50));
  assert.equal(out[0].text, '文'.repeat(200));
});

test('sanitizeEvents：事件数上限 50、cron 超 100 字符回退、emotionDeltas 未知键剥离', () => {
  const many = Array.from({ length: 55 }, (_, i) => ({ id: `e${i}` }));
  const out = sanitizeEvents(many);
  assert.equal(out.length, 50);
  assert.equal(out[0].id, 'e0');
  assert.equal(out[49].id, 'e49');
  const longCron = `0 9 ${Array.from({ length: 60 }, () => '1').join(',')} * *`;
  assert.ok([...longCron].length > 100);
  assert.equal(sanitizeEvents([{ id: 'a', cron: longCron }])[0].cron, '* * * * *');
  const okCron = `0 9 ${Array.from({ length: 44 }, () => '1').join(',')} * *`;
  assert.ok([...okCron].length <= 100);
  assert.equal(sanitizeEvents([{ id: 'b', cron: okCron }])[0].cron, okCron);
  const deltas = sanitizeEvents([{ id: 'c', emotionDeltas: { joy: 0.5, junk: 1, calm: -0.2, '': 3 } }]);
  assert.deepEqual(deltas[0].emotionDeltas, { joy: 0.5, calm: -0.2 });
});

test('sanitizeEvents：互斥组内 cron 与组首不一致的成员被丢弃（顺序不变）', () => {
  const out = sanitizeEvents([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *' },
    { id: 'b', exclusiveGroup: 'g', cron: '0 10 * * *' },
    { id: 'c', exclusiveGroup: 'g', cron: '0 9 * * *' },
    { id: 'd', exclusiveGroup: '', cron: '0 10 * * *' },
  ]);
  assert.deepEqual(out.map((e) => e.id), ['a', 'c', 'd']);
  const out2 = sanitizeEvents([
    { id: 'x', exclusiveGroup: 'h' },
    { id: 'y', exclusiveGroup: 'h' },
  ]);
  assert.deepEqual(out2.map((e) => e.id), ['x', 'y']);
});

test('validateEventGroups：组内 cron 不一致 → 硬拒绝', () => {
  const cronBad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.5 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 10 * * *', probability: 0.5 },
  ]);
  assert.deepEqual(cronBad, { ok: false, error: '互斥组「g」内事件的定时不一致（cron 必须相同）' });
  assert.equal(validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.6 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.4 },
  ]), null);
  const probBad = validateEventGroups([
    { id: 'a', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.8 },
    { id: 'b', exclusiveGroup: 'g', cron: '0 9 * * *', probability: 0.8 },
  ]);
  assert.deepEqual(probBad, { ok: false, error: '互斥组「g」的概率总和 1.6 超过 1' });
});

const eventCfg = {
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'e1', name: '事件一', text: '今天精神不错。', cron: '0 9 * * *', probability: 1, cooldownDays: 2,
      durationMinutes: 480, sleepinessDelta: 10, emotionDeltas: { calm: -0.2, joy: 0.2 },
    },
    { id: 'never', name: '永不出', text: '概率零。', cron: '* * * * *', probability: 0, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 0, emotionDeltas: {} },
  ],
};

test('rollDailyEvents：匹配分钟掷一次、同分钟不重掷、cron 不匹配不触发', () => {
  const s1 = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  assert.equal(s1.activeEffects.length, 1);
  assert.equal(s1.sleepiness, 10);
  assert.equal(s1.eventLastMinute.e1, Math.floor(NINE_AM / 60000));
  const s2 = rollDailyEvents(s1, eventCfg, NINE_AM + 30e3, TZ);
  assert.deepEqual(s2, s1);
  const s3 = rollDailyEvents(s1, eventCfg, NINE_AM + 60e3, TZ);
  assert.equal(s3.activeEffects.length, 1);
  assert.equal(s3.sleepiness, 10);
  assert.equal(s3.eventLastMinute.e1, Math.floor(NINE_AM / 60000));
  const s4 = rollDailyEvents(s3, eventCfg, NINE_AM + DAY, TZ);
  assert.equal(s4.eventLastMinute.e1, Math.floor((NINE_AM + DAY) / 60000));
});

test('rollDailyEvents：效果应用——sleepiness/emotions/activeEffects/eventLastHit', () => {
  const s = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  assert.equal(s.sleepiness, 10);
  assert.ok(Math.abs(s.emotions.joy - 0.26) < 1e-9);
  assert.ok(Math.abs(s.emotions.calm - 0.6) < 1e-9);
  assert.ok(Math.abs(sum(s.emotions) - 1) < 1e-9);
  const eff = s.activeEffects[0];
  assert.equal(eff.eventId, 'e1');
  assert.equal(eff.name, '事件一');
  assert.equal(eff.endsAt, NINE_AM + 480 * 60e3);
  assert.match(eff.id, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.equal(s.eventLastHit.e1, NINE_AM);
});

test('rollDailyEvents：冷却——第 2 天跳过、第 3 天再命中', () => {
  const s1 = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  assert.equal(s1.activeEffects.length, 1);
  const s2 = rollDailyEvents(s1, eventCfg, NINE_AM + DAY, TZ);
  assert.equal(s2.activeEffects.length, 1);
  assert.equal(s2.sleepiness, 10);
  assert.equal(s2.eventLastMinute.e1, Math.floor((NINE_AM + DAY) / 60000));
  const s3 = rollDailyEvents(s2, eventCfg, NINE_AM + 2 * DAY, TZ);
  assert.equal(s3.activeEffects.length, 2);
  assert.equal(s3.sleepiness, 20);
});

test('rollDailyEvents：开关关闭不掷、probability 0 消耗分钟但不生效', () => {
  const off = rollDailyEvents(baseState(), { ...eventCfg, randomEventsEnabled: false }, NINE_AM, TZ);
  assert.deepEqual(off.activeEffects, []);
  assert.deepEqual(off.eventLastMinute, {});
  const onlyNever = {
    randomEventsEnabled: true,
    randomEvents: [{ id: 'n', name: 'N', text: 'x', cron: '* * * * *', probability: 0, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 9, emotionDeltas: {} }],
  };
  const s = rollDailyEvents(baseState(), onlyNever, NOON, TZ);
  assert.equal(s.sleepiness, 0);
  assert.deepEqual(s.emotions, DEFAULT_EMOTIONS());
  assert.equal(s.activeEffects.length, 0);
  assert.equal(s.eventLastMinute.n, Math.floor(NOON / 60000));
});

test('expireEvents / activeEvents：endsAt≤now 过滤', () => {
  const s = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  const before = expireEvents(s, NINE_AM + 480 * 60e3 - 1);
  assert.equal(before.activeEffects.length, 1);
  const after = expireEvents(s, NINE_AM + 480 * 60e3);
  assert.equal(after.activeEffects.length, 0);
  assert.equal(activeEvents(s, NINE_AM + 480 * 60e3).length, 0);
  const act = activeEvents(s, NINE_AM);
  assert.deepEqual(act, [{ eventId: 'e1', name: '事件一', text: '今天精神不错。', endsAt: NINE_AM + 480 * 60e3 }]);
});

test('forceRoll：忽略 cron/probability/每分钟闸/冷却，直接应用一次', () => {
  const s1 = rollDailyEvents(baseState(), eventCfg, NINE_AM, TZ);
  const s2 = forceRoll(s1, { ...eventCfg, randomEventsEnabled: false }, 'e1', NINE_AM + 3600e3);
  assert.equal(s2.activeEffects.length, 2);
  assert.equal(s2.sleepiness, 20);
  const s3 = forceRoll(s1, eventCfg, undefined, NINE_AM + 3600e3);
  assert.equal(s3.activeEffects.length, 3);
  const s4 = forceRoll(s1, eventCfg, 'nope', NINE_AM + 3600e3);
  assert.deepEqual(s4, s1);
});

const groupCfg = (overrides = {}) => ({
  randomEventsEnabled: true,
  randomEvents: [
    { id: 'a', name: '事件A', text: '甲。', cron: '* * * * *', probability: 0, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 1, emotionDeltas: {}, exclusiveGroup: 'g', ...overrides.a },
    { id: 'b', name: '事件B', text: '乙。', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 2, emotionDeltas: {}, exclusiveGroup: 'g', ...overrides.b },
  ],
});

test('exclusiveGroup：第一个命中（概率 1）即停止本组', () => {
  const cfg = groupCfg({ a: { probability: 1 }, b: { probability: 0 } });
  const s = rollDailyEvents(baseState(), cfg, NOON, TZ);
  assert.equal(s.activeEffects.length, 1);
  assert.equal(s.activeEffects[0].eventId, 'a');
  assert.equal(s.sleepiness, 1);
  assert.equal(s.eventLastHit.b, undefined);
});

test('exclusiveGroup：组内第一个冷却中/未命中 → 第二个可生效', () => {
  const st = baseState();
  st.eventLastHit.a = NOON;
  const s = rollDailyEvents(st, groupCfg({ a: { cooldownDays: 2 } }), NOON + DAY, TZ);
  assert.equal(s.activeEffects.length, 1);
  assert.equal(s.activeEffects[0].eventId, 'b');
  assert.equal(s.sleepiness, 2);
  const s2 = rollDailyEvents(baseState(), groupCfg(), NOON, TZ);
  assert.equal(s2.activeEffects.length, 1);
  assert.equal(s2.activeEffects[0].eventId, 'b');
  assert.equal(s2.sleepiness, 2);
});

test('exclusiveGroup：不同组与空组事件同一分钟可同时生效', () => {
  const cfg = {
    randomEventsEnabled: true,
    randomEvents: [
      { id: 'a', name: 'A', text: '甲', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 1, emotionDeltas: {}, exclusiveGroup: 'x' },
      { id: 'b', name: 'B', text: '乙', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 2, emotionDeltas: {}, exclusiveGroup: 'y' },
      { id: 'c', name: 'C', text: '丙', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 3, emotionDeltas: {}, exclusiveGroup: '' },
      { id: 'd', name: 'D', text: '丁', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 4, emotionDeltas: {}, exclusiveGroup: '' },
    ],
  };
  const s = rollDailyEvents(baseState(), cfg, NOON, TZ);
  assert.deepEqual(s.activeEffects.map((e) => e.eventId).sort(), ['a', 'b', 'c', 'd']);
  assert.equal(s.sleepiness, 10);
});

test('exclusiveGroup：forceRoll 无视组闸，同组两个都可生效', () => {
  const cfg = groupCfg({ a: { probability: 1 }, b: { probability: 0 } });
  const s1 = rollDailyEvents(baseState(), cfg, NOON, TZ);
  assert.equal(s1.activeEffects.length, 1);
  assert.equal(s1.activeEffects[0].eventId, 'a');
  const s2 = forceRoll(s1, cfg, 'b', NOON + 3600e3);
  assert.equal(s2.activeEffects.length, 2);
  assert.equal(s2.activeEffects[1].eventId, 'b');
  assert.equal(s2.sleepiness, 3);
});

test('previewEvents：未来 24h 下一次匹配、排序、概率与组透传', () => {
  const eight = Date.UTC(2026, 11, 1, 0, 0, 0);
  const events = [
    { id: 'a', name: '事件A', cron: '0 9 * * *', probability: 0.7 },
    { id: 'b', name: '事件B', cron: '30 9 * * *', probability: 0.5, exclusiveGroup: 'g' },
  ];
  const rows = previewEvents(events, baseState(), eight, TZ);
  assert.deepEqual(rows, [
    { id: 'a', name: '事件A', nextAt: Date.UTC(2026, 11, 1, 1, 0, 0), probability: 0.7, blockedUntil: null, exclusiveGroup: '' },
    { id: 'b', name: '事件B', nextAt: Date.UTC(2026, 11, 1, 1, 30, 0), probability: 0.5, blockedUntil: null, exclusiveGroup: 'g' },
  ]);
  const ten = Date.UTC(2026, 11, 1, 2, 0, 0);
  const rows2 = previewEvents([{ id: 'a', name: 'A', cron: '0 9 * * *', probability: 0.7 }], baseState(), ten, TZ);
  assert.equal(rows2[0].nextAt, Date.UTC(2026, 11, 2, 1, 0, 0));
});

test('previewEvents：冷却 → blockedUntil 正确、冷却后下一次匹配或 null', () => {
  const ten = Date.UTC(2026, 11, 1, 2, 0, 0);
  const st = baseState();
  st.eventLastHit.a = ten - 12 * 3600e3;
  const rows = previewEvents(
    [{ id: 'a', name: 'A', cron: '0 9 * * *', probability: 0.7, cooldownDays: 1 }],
    st, ten, TZ,
  );
  assert.equal(rows[0].blockedUntil, st.eventLastHit.a + 86400e3);
  assert.equal(rows[0].nextAt, Date.UTC(2026, 11, 2, 1, 0, 0));
  const rows2 = previewEvents(
    [{ id: 'a', name: 'A', cron: '0 9 * * *', probability: 0.7, cooldownDays: 2 }],
    st, ten, TZ,
  );
  assert.equal(rows2[0].nextAt, null);
  assert.equal(rows2[0].blockedUntil, st.eventLastHit.a + 2 * 86400e3);
});

test('previewEvents：nextAt 升序、超 20 行截断', () => {
  const eight = Date.UTC(2026, 11, 1, 0, 0, 0);
  const events = Array.from({ length: 25 }, (_, i) => ({
    id: `e${i}`, name: `E${i}`, cron: `${i} 9 * * *`, probability: 0.5, exclusiveGroup: '',
  }));
  const rows = previewEvents(events, baseState(), eight, TZ);
  assert.equal(rows.length, 20);
  assert.equal(rows[0].id, 'e0');
  assert.equal(rows[19].id, 'e19');
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i].nextAt >= rows[i - 1].nextAt);
});
