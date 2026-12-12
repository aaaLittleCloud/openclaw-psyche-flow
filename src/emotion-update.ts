/**
 * openclaw-psyche-flow — automatic emotion update (MOOD-V2).
 *
 * Uses subagent.complete (tool-agnostic background inference; api.runtime.llm.complete is disabled)
 * to have the model output a strict JSON emotion distribution; confidence gate + 6:4 blend
 * (model : current), silent degradation on failure, never throws.
 */
import { clamp } from './utils.js';
import { advanceEmotions, normalizeEmotions, blendToward, EMOTION_IDS, parseConfidence } from './emotions.js';
import { resolveAgentState } from './state.js';
import { EMOTION_PROMPT } from './prompts.js';
import type { ResolvedConfig } from './config.js';
import type { AgentStateStore } from './state-store.js';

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

/** Parse the model's strict JSON output: {emotions:{<english-id>:<percentage>}, confidence}; returns null on failure. */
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
      const raw = emotions[id];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
      values[id] = clamp(raw, 0, 100) / 100;
    }
    return { values, confidence: parseConfidence(obj.confidence) };
  } catch {
    return null;
  }
}

/**
 * Automatic emotion update: debounce + turn threshold + confidence gate + 6:4 blend + silent failure.
 * Reads the agent's buffered exchanges (state.pendingExchange), and runs when either the debounce has
 * elapsed or enough turns accumulated (minTurns) — so a busy conversation doesn't have to wait the
 * full debounce. Feeds the whole debounce window of buffered exchanges to the model.
 *
 * Robustness: the buffer is only drained when the update actually lands. If inference throws, the
 * model returns non-JSON, or confidence is below the gate, the drained exchanges are put back and
 * lastMoodUpdate is rolled back — so a failed attempt neither loses conversation nor resets the
 * debounce (which would silently stall future updates).
 *
 * minTurns caveat: minTurns is a "skip the debounce wait" threshold. minTurns=1 means EVERY buffered
 * turn triggers an inference immediately (the debounce is effectively bypassed); set it ≥2 unless you
 * want one subagent call per turn.
 *
 * Returns a Promise the caller (agent_end) must await — `subagent.complete` has to finish inside the
 * hook's async work scope, otherwise the host closes the scope and rejects the call with
 * `Async work scope is closed`. Never throws.
 */
export function scheduleEmotionUpdate(
  store: AgentStateStore,
  getConfig: () => ResolvedConfig,
  infer: InferFn,
  agentId: string,
): Promise<void> {
  const now = Date.now();

  return (async () => {
    try {
      // Phase 1 (locked): decide whether to run, drain the buffered window, write placeholder.
      const planned = await store.withAgentLock(agentId, async () => {
        const state = await store.get(agentId);
        const cfg = resolveAgentState(state, getConfig()).emotionUpdate;
        if (!cfg || cfg.updateEnabled !== true) return null;
        const debounceMs = clamp(cfg.debounceMinutes, 0.05, 1440) * 60_000;
        const last = state.lastMoodUpdate && Number.isFinite(state.lastMoodUpdate.at) ? state.lastMoodUpdate.at : 0;
        const buffered = state.pendingExchange.length;
        if (buffered === 0) return null;
        // Trigger when the debounce has elapsed, or when enough turns accumulated (skip the wait).
        const debounced = last > 0 && now - last < debounceMs;
        if (debounced && buffered < cfg.minTurns) return null;
        const windowStart = now - debounceMs;
        const texts = state.pendingExchange
          .filter((e) => e.at >= windowStart)
          .map((e) => e.text);
        const exchange = texts.join('\n').trim();
        if (exchange === '') return null;
        const drained = state.pendingExchange;
        const prevLast = state.lastMoodUpdate;
        state.pendingExchange = [];
        state.lastMoodUpdate = { at: now, reason: '' };
        await store.set(agentId, state);
        return { ...cfg, exchange, drained, prevLast };
      });
      if (!planned) return;

      // Put the drained buffer back and roll back the debounce anchor when the update did not land.
      const restore = async (): Promise<void> => {
        await store.withAgentLock(agentId, async () => {
          const s = await store.get(agentId);
          const merged = [...planned.drained, ...s.pendingExchange];
          s.pendingExchange = merged.slice(-50);
          s.lastMoodUpdate = planned.prevLast;
          await store.set(agentId, s);
        });
      };

      const timeoutMs = clamp(planned.timeoutMs, 1000, 60000);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let text = '';
      try {
        const res = await infer({
          agentId: agentId.trim() !== '' ? agentId.trim() : getConfig().defaultAgentId,
          message: planned.exchange,
          extraSystemPrompt: EMOTION_PROMPT,
          timeoutMs,
          signal: controller.signal,
        });
        text = res.text;
      } catch {
        // Silent failure: mood unchanged, buffer and debounce restored.
        await restore();
        return;
      } finally {
        clearTimeout(timer);
      }

      const parsed = parseEmotionJson(text);
      if (!parsed) {
        console.warn('psyche-flow: emotion update produced non-JSON; mood unchanged');
        await restore();
        return;
      }
      if (parsed.confidence < planned.minConfidence) {
        await restore();
        return;
      }

      // Phase 2 (locked): apply emotion update (read latest, advance, blend, write back), serialized with sleepiness drain.
      await store.withAgentLock(agentId, async () => {
        const fresh = await store.get(agentId);
        const categories = resolveAgentState(fresh, getConfig()).emotionCategories;
        const adv = advanceEmotions(categories, fresh.emotions, fresh.updatedAt, Date.now());
        const mixed = blendToward(adv.values, parsed.values, planned.blend);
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
