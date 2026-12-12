import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../src/tools.ts';
import { AgentStateStore } from '../src/state-store.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultAgentState, resolveAgentState } from '../src/state.ts';

/** 内存版 backend，验证 store 读写链路。 */
function makeStore(cfg) {
  const mem = new Map();
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => { mem.set(key, value); },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend, () => cfg);
  return { store, mem };
}

const CTX = { agentId: 'main', sessionKey: 'agent:main', sessionId: 's1' };

test('configSet scope=agent 改 emotions.updateEnabled 不丢失自定义 categories', async () => {
  const cfg = resolveConfig({
    whitelist: ['main'],
    emotions: { categories: [{ id: 'joy', name: '愉悦', halfLifeHours: 2, baseline: 0.5 }] },
  });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { updateEnabled: false } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionUpdate.updateEnabled, false);
  assert.equal(st.emotionCategories.find((c) => c.id === 'joy').baseline, 0.5, '自定义 baseline 不应被回退默认 0.06');
});

test('configSet scope=agent 改 emotions.minTurns 持久化到 agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { minTurns: 7 } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionUpdate.minTurns, 7, 'minTurns 应随 emotions 覆盖持久化');
});

test('configSet scope=template 改 scheduleTypes 按 id 增量合并（不丢其它 id 速率）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], allowTemplateWrites: true, scheduleTypes: [{ id: 'work', sleepinessPerHour: 3 }] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { scheduleTypes: [{ id: 'sport', sleepinessPerHour: 10 }] } });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleTypes.find((t) => t.id === 'work').sleepinessPerHour, 3, 'work 速率应保留');
  assert.equal(currentCfg.scheduleTypes.find((t) => t.id === 'sport').sleepinessPerHour, 10, 'sport 速率应更新');
});

test('psyche_state_reset 用真实 agentId 构造默认态，并还原模板的初始困倦与初始情绪', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], initialSleepiness: 25, emotions: { categories: [{ id: 'joy', baseline: 0.5 }] } });
  const { store, mem } = makeStore(cfg);
  await store.set('main', { ...defaultAgentState('STALE', cfg), sleepiness: 80, emotions: { calm: 1, joy: 0, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 } });
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {} },
    CTX,
  );
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', {});
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.agentId, 'main', 'reset 应保留真实 agentId');
  assert.equal(st.sleepiness, 25, 'reset 后困倦应回到模板 initialSleepiness');
  assert.ok(st.emotions.joy > 0.3, 'reset 后初始情绪应来自模板 baseline 归一化');
});

test('psyche_state_reset scope=emotions 只重置情绪，不动困倦/日程/事件', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], initialSleepiness: 10 });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { joy: 0.5, sadness: 0, anger: 0, calm: 0.5, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  s.moodHistory = [{ at: Date.now(), reason: 'x' }];
  s.sleepiness = 60;
  s.sleepinessAt = Date.now();
  s.scheduleItems = [{ id: 'd1', title: '吃饭', weekday: 1, start: '12:00', end: '13:00', type: 'normal', note: '' }];
  s.activeEffects = [{ eventId: 'e', id: 'x', name: 'n', text: 't', endsAt: Date.now() + 1000 }];
  await store.set('main', s);

  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'emotions' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.ok(Math.abs(st.emotions.calm - 0.8) < 1e-9, '情绪应还原到默认基线');
  assert.deepEqual(st.moodHistory, [], '情绪历史应清空');
  assert.equal(st.sleepiness, 60, '困倦应保持不变');
  assert.equal(st.scheduleItems.length, 1, '日程应保持不变');
  assert.equal(st.activeEffects.length, 1, '事件效果应保持不变');
});

test('psyche_state_reset scope=config 只重置配置参数，不动情绪/困倦/日程', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], timezone: 'Asia/Shanghai', budgetChars: 1200 });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.timezone = 'UTC';
  s.budgetChars = 3000;
  s.sleepiness = 70;
  s.emotions = { joy: 0.4, sadness: 0, anger: 0, calm: 0.6, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  await store.set('main', s);

  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'config' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.timezone, undefined, '时区覆盖应回 unset（而非固化模板值）');
  assert.equal(st.budgetChars, undefined, '注入预算覆盖应回 unset');
  assert.equal(resolveAgentState(st, cfg).timezone, 'Asia/Shanghai', '解析后应回退全局时区');
  assert.equal(resolveAgentState(st, cfg).budgetChars, 1200, '解析后应回退全局预算');
  assert.equal(st.sleepiness, 70, '困倦应保持不变');
  assert.ok(Math.abs(st.emotions.calm - 0.6) < 1e-9, '情绪分布应保持不变');
});

test('scheduleSet scope=global 默认允许（allowSharedSchedule 默认 true）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: '开会', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 1, '全局日程应被写入');
});

test('scheduleSet scope=global 显式 allowSharedSchedule=false 时被拒绝', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], allowSharedSchedule: false });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: '开会', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /allowSharedSchedule/);
  assert.equal(currentCfg.scheduleItems.length, 0, '全局日程不应被写入');
});

test('scheduleSet scope=global 开启 allowSharedSchedule 后写入全局日程', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], allowSharedSchedule: true });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: '开会', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 1, '全局日程应被写入');
});

test('configSet scope=template 默认被拒绝（allowTemplateWrites=false）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /allowTemplateWrites/);
  assert.equal(currentCfg.timezone, 'Asia/Shanghai', '模板不应被写入');
});

test('scheduleQuery scope=global 非白名单 agent 被拒绝（即使 allowSharedSchedule=true）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], allowSharedSchedule: true });
  const { store } = makeStore(cfg);
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {} },
    { agentId: 'other', sessionKey: 'agent:other', sessionId: 's2' },
  );
  const scheduleQuery = tools.find((t) => t.name === 'psyche_schedule_query');
  const res = await scheduleQuery.execute('c1', { scope: 'global' });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /无法确定当前 agent/);
});

test('configSet scope=template 非白名单 agent 被拒绝（即使 allowTemplateWrites=true）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], allowTemplateWrites: true });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    { agentId: 'other', sessionKey: 'agent:other', sessionId: 's2' },
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /无法确定当前 agent/);
  assert.equal(currentCfg.timezone, 'Asia/Shanghai', '模板不应被写入');
});

test('AgentStateStore.get 回填缺失 agentId（与 set 对称）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const dirty = defaultAgentState('main', cfg);
  dirty.agentId = '';
  mem.set('agent:main', dirty);
  const st = await store.get('main');
  assert.equal(st.agentId, 'main', '读出的态应回填真实 agentId');
});

test('withAgentLock 串行链 settle 后清理自身锁（locks 不再只增不减）', async () => {
  const cfg = resolveConfig({});
  const { store } = makeStore(cfg);
  const out = await store.withAgentLock('main', async () => 42);
  assert.equal(out, 42);
  assert.equal(store.locks.size, 0, '链尾 settle 后应删除自己');
  await store.withAgentLock('main', async () => {});
  await store.withAgentLock('main', async () => {});
  assert.equal(store.locks.size, 0, '多次串行调用后仍应为空');
});

test('configSet scope=agent 的 initialSleepiness 被忽略（不再是当前困倦的 legacy 别名）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.sleepiness = 40;
  await store.set('main', s);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { initialSleepiness: 80 } });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /仅 scope=template 有效/);
  assert.equal(mem.get('agent:main').sleepiness, 40, '当前困倦不应被 initialSleepiness 覆盖');
});

test('psyche_config_query 报告 debounce/minTurns/timeoutMs', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { debounceMinutes: 5, minTurns: 6, timeoutMs: 12000 } });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configQuery = tools.find((t) => t.name === 'psyche_config_query');
  const res = await configQuery.execute('c1', {});
  assert.equal(res.details.ok, true);
  const text = res.content[0].text;
  assert.match(text, /防抖 5 分钟/);
  assert.match(text, /累积触发 ≥6 轮/);
  assert.match(text, /推理超时 12s/);
});
