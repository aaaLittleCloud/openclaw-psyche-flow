/**
 * openclaw-psyche-flow — 情绪自动更新（MOOD-V2）。
 *
 * 通过 subagent.complete（工具无关的后台推理，禁用 api.runtime.llm.complete）让模型输出
 * 严格 JSON 情绪分布；置信度门槛 + 6:4 混合（模型 : 当前），失败静默降级、绝不 throw。
 */
import { clamp } from './utils.js';
import { advanceEmotions, normalizeEmotions, blendToward, EMOTION_NAMES, EMOTION_IDS, parseConfidence } from './emotions.js';
import { resolveSessionState } from './state.js';
import type { ResolvedConfig } from './config.js';
import type { SessionStateStore } from './state-store.js';

/** 情绪更新提示词（中文，严格 JSON）。 */
export const EMOTION_PROMPT =
  '你是对话伙伴的内心情绪维护者。根据最近这段对话，更新你的情绪分布（8 类各为整数百分比，和为 100）。平静是默认状态，没有明显刺激时平静应占主导；正面互动提升愉悦，吵架/冒犯提升愤怒，坏消息/难过提升悲伤，担忧提升恐惧，反感提升厌恶，意外信息提升惊讶，不屑提升轻蔑。输出严格 JSON：{"emotions":{"愉悦":..,"悲伤":..,"愤怒":..,"平静":..,"恐惧":..,"厌恶":..,"惊讶":..,"轻蔑":..},"confidence":0..100}。confidence 表示你这次判断有多确定（0=完全不确定，100=非常确定）。';

/** 后台推理回调（由宿主注入 subagent.complete）。 */
export type InferFn = (params: {
  agentId: string;
  message: string;
  extraSystemPrompt: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<{ text: string }>;

/** 剥掉 ```json 围栏。 */
function stripFences(s: string): string {
  const t = String(s ?? '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  return m ? m[1].trim() : t;
}

interface ParsedEmotion {
  values: Record<string, number>;
  confidence: number;
}

/** 解析模型输出的严格 JSON：{emotions:{中文名:百分比}, confidence}；失败返回 null。 */
function parseEmotionJson(text: string): ParsedEmotion | null {
  try {
    if (typeof text !== 'string' || text.trim() === '') return null;
    const cleaned = stripFences(text);
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    const obj = JSON.parse(cleaned.slice(start, end + 1));
    const emotions = obj && typeof obj === 'object' ? obj.emotions : null;
    if (!emotions || typeof emotions !== 'object' || Array.isArray(emotions)) return null;
    const values: Record<string, number> = {};
    for (const id of EMOTION_IDS) {
      const raw = emotions[EMOTION_NAMES[id]];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
      values[id] = clamp(raw, 0, 100) / 100;
    }
    return { values, confidence: parseConfidence(obj.confidence) };
  } catch {
    return null;
  }
}

/**
 * fire-and-forget 情绪自动更新：防抖 + 置信度门槛 + 6:4 混合 + 失败静默。
 * 不 await、不 throw；调度时先写 lastMoodUpdate.at 防重入。
 */
export function scheduleEmotionUpdate(
  store: SessionStateStore,
  getConfig: () => ResolvedConfig,
  infer: InferFn,
  sessionKey: string,
  agentId: string | undefined,
  exchange: string,
): void {
  if (exchange.trim() === '') return;
  const now = Date.now();

  void (async () => {
    try {
      // 阶段 1（持锁）：检查开关与防抖，写入防重入占位；返回情绪更新参数快照。
      const emo = await store.withSessionLock(sessionKey, async () => {
        const state = await store.get(sessionKey);
        const cfg = resolveSessionState(state, getConfig()).emotionUpdate;
        if (!cfg || cfg.updateEnabled !== true) return null;
        const debounceMs = clamp(cfg.debounceMinutes, 0.05, 1440) * 60_000;
        const last = state.lastMoodUpdate && Number.isFinite(state.lastMoodUpdate.at) ? state.lastMoodUpdate.at : 0;
        if (last > 0 && now - last < debounceMs) return null;
        state.lastMoodUpdate = { at: now, reason: '' };
        await store.set(sessionKey, state);
        return { ...cfg };
      });
      if (!emo) return;

      const timeoutMs = clamp(emo.timeoutMs, 1000, 60000);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let text = '';
      try {
        const res = await infer({
          agentId: agentId && agentId.trim() !== '' ? agentId.trim() : getConfig().defaultAgentId,
          message: exchange,
          extraSystemPrompt: EMOTION_PROMPT,
          timeoutMs,
          signal: controller.signal,
        });
        text = res.text;
      } catch {
        // 失败静默：心情保持不变
        return;
      } finally {
        clearTimeout(timer);
      }

      const parsed = parseEmotionJson(text);
      if (!parsed) {
        console.warn('psyche-flow: emotion update produced non-JSON; mood unchanged');
        return;
      }
      if (parsed.confidence < emo.minConfidence) return;

      // 阶段 2（持锁）：应用情绪更新（读最新、推进、混合、写回），与困倦消耗串行。
      await store.withSessionLock(sessionKey, async () => {
        const fresh = await store.get(sessionKey);
        const categories = resolveSessionState(fresh, getConfig()).emotionCategories;
        const adv = advanceEmotions(categories, fresh.emotions, fresh.updatedAt, Date.now());
        const mixed = blendToward(adv.values, parsed.values, emo.blend);
        fresh.emotions = normalizeEmotions(mixed);
        fresh.updatedAt = Date.now();
        fresh.lastMoodUpdate = { at: Date.now(), reason: '' };
        if (!Array.isArray(fresh.moodHistory)) fresh.moodHistory = [];
        fresh.moodHistory.unshift({ at: Date.now(), reason: '' });
        await store.set(sessionKey, fresh);
      });
    } catch (error) {
      console.warn('psyche-flow: emotion update failed', error);
    }
  })();
}
