/**
 * openclaw-psyche-flow — automatic emotion update (MOOD-V2).
 *
 * Uses subagent.complete (tool-agnostic background inference; api.runtime.llm.complete is disabled)
 * to have the model output a strict JSON emotion distribution; confidence gate + 6:4 blend
 * (model : current), silent degradation on failure, never throws.
 */
import { clamp } from './utils.js';
import { advanceEmotions, normalizeEmotions, blendToward, EMOTION_NAMES, EMOTION_IDS, parseConfidence } from './emotions.js';
import { resolveAgentState } from './state.js';
import type { ResolvedConfig } from './config.js';
import type { AgentStateStore } from './state-store.js';

/** Emotion-update prompt (Chinese, strict JSON). */
export const EMOTION_PROMPT =
  '你是对话伙伴的内心情绪维护者。根据最近这段对话，更新你的情绪分布（8 类各为整数百分比，和为 100）。平静是默认状态，没有明显刺激时平静应占主导；正面互动提升愉悦，吵架/冒犯提升愤怒，坏消息/难过提升悲伤，担忧提升恐惧，反感提升厌恶，意外信息提升惊讶，不屑提升轻蔑。输出严格 JSON：{"emotions":{"愉悦":..,"悲伤":..,"愤怒":..,"平静":..,"恐惧":..,"厌恶":..,"惊讶":..,"轻蔑":..},"confidence":0..100}。confidence 表示你这次判断有多确定（0=完全不确定，100=非常确定）。';

/** Background inference callback (host injects subagent.complete). */
export type InferFn = (params: {
  agentId: string;
  message: string;
  extraSystemPrompt: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<{ text: string }>;

/** Strip ```json fences. */
function stripFences(s: string): string {
  const t = String(s ?? '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  return m ? m[1].trim() : t;
}

interface ParsedEmotion {
  values: Record<string, number>;
  confidence: number;
}

/** Parse the model's strict JSON output: {emotions:{<name>:<percentage>}, confidence}; returns null on failure. */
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
 * Fire-and-forget automatic emotion update: debounce + confidence gate + 6:4 blend + silent failure.
 * Not awaited, not thrown; on schedule, write lastMoodUpdate.at first as a re-entry guard.
 */
export function scheduleEmotionUpdate(
  store: AgentStateStore,
  getConfig: () => ResolvedConfig,
  infer: InferFn,
  agentId: string,
  exchange: string,
): void {
  if (exchange.trim() === '') return;
  const now = Date.now();

  void (async () => {
    try {
      // Phase 1 (locked): check switch and debounce, write re-entry placeholder; return emotion-update param snapshot.
      const emo = await store.withAgentLock(agentId, async () => {
        const state = await store.get(agentId);
        const cfg = resolveAgentState(state, getConfig()).emotionUpdate;
        if (!cfg || cfg.updateEnabled !== true) return null;
        const debounceMs = clamp(cfg.debounceMinutes, 0.05, 1440) * 60_000;
        const last = state.lastMoodUpdate && Number.isFinite(state.lastMoodUpdate.at) ? state.lastMoodUpdate.at : 0;
        if (last > 0 && now - last < debounceMs) return null;
        state.lastMoodUpdate = { at: now, reason: '' };
        await store.set(agentId, state);
        return { ...cfg };
      });
      if (!emo) return;

      const timeoutMs = clamp(emo.timeoutMs, 1000, 60000);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let text = '';
      try {
        const res = await infer({
          agentId: agentId.trim() !== '' ? agentId.trim() : getConfig().defaultAgentId,
          message: exchange,
          extraSystemPrompt: EMOTION_PROMPT,
          timeoutMs,
          signal: controller.signal,
        });
        text = res.text;
      } catch {
        // Silent failure: mood stays unchanged.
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

      // Phase 2 (locked): apply emotion update (read latest, advance, blend, write back), serialized with sleepiness drain.
      await store.withAgentLock(agentId, async () => {
        const fresh = await store.get(agentId);
        const categories = resolveAgentState(fresh, getConfig()).emotionCategories;
        const adv = advanceEmotions(categories, fresh.emotions, fresh.updatedAt, Date.now());
        const mixed = blendToward(adv.values, parsed.values, emo.blend);
        fresh.emotions = normalizeEmotions(mixed);
        fresh.updatedAt = Date.now();
        fresh.lastMoodUpdate = { at: Date.now(), reason: '' };
        if (!Array.isArray(fresh.moodHistory)) fresh.moodHistory = [];
        fresh.moodHistory.unshift({ at: Date.now(), reason: '' });
        await store.set(agentId, fresh);
      });
    } catch (error) {
      console.warn('psyche-flow: emotion update failed', error);
    }
  })();
}
