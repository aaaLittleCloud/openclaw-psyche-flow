/**
 * openclaw-psyche-flow — automatic emotion update.
 *
 * Uses subagent.complete (tool-agnostic background inference; api.runtime.llm.complete is disabled)
 * to have the model output the 7 non-calm per-hour growth rates plus a sleepinessRate; confidence gate
 * + silent degradation on failure, never throws. Sleepiness is set by the model here as a rate and also
 * drains per reply character.
 */
import { clamp } from './utils.js';
import { advanceSleepiness, sanitizeSleepinessRate } from './energy.js';
import { advanceEmotions, EMOTION_IDS, parseConfidence } from './emotions.js';
import { resolveAgentState } from './state.js';
import { EMOTION_PROMPT, EMOTION_DATA_GUARD } from './prompts.js';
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

/** Placeholder reason written in Phase 1 while inference is in flight. restore() only rolls back the
 *  debounce anchor when it is still this placeholder, so a concurrent successful update isn't clobbered. */
const PENDING_REASON = 'Emotion update inference in progress';

interface ParsedEmotion {
  growth: Record<string, number>;
  sleepinessRate: number;
  confidence: number;
}

/**
 * Parse the model's JSON output:
 *   {"growth":{"joy":0.1,...,"contempt":0},"sleepinessRate":-5,"confidence":70}
 * growth = the 7 non-calm per-hour activation rates (0..1); sleepinessRate = per-hour sleepiness change
 * (-20..20, negative = recover, missing/invalid = 0 = hold); confidence = 0..100. Missing growth keys
 * default to 0. Returns null only on malformed JSON / missing growth.
 */
function parseEmotionJson(text: string): ParsedEmotion | null {
  try {
    if (typeof text !== 'string' || text.trim() === '') return null;
    const cleaned = stripFences(text);
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    const obj = JSON.parse(cleaned.slice(start, end + 1));
    const growthRaw = obj && typeof obj === 'object' ? obj.growth : null;
    if (!growthRaw || typeof growthRaw !== 'object' || Array.isArray(growthRaw)) return null;
    const growth: Record<string, number> = {};
    for (const id of EMOTION_IDS) {
      if (id === 'calm') continue; // calm has no growth parameter
      const raw = growthRaw[id];
      if (raw === undefined) { growth[id] = 0; continue; }
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
      growth[id] = clamp(raw, 0, 1);
    }
    return { growth, sleepinessRate: sanitizeSleepinessRate(obj.sleepinessRate), confidence: parseConfidence(obj.confidence) };
  } catch {
    return null;
  }
}

/**
 * Automatic emotion update: debounce + turn threshold + confidence gate + silent failure.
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
        const windowEntries = state.pendingExchange.filter((e) => e.at >= windowStart);
        const exchange = windowEntries.map((e) => e.text).join('\n').trim();
        if (exchange === '') return null;
        // Drain only the entries actually fed to the model; preserve older (out-of-window) entries so a
        // successful update never silently drops buffered conversation that was never sent.
        const drained = windowEntries;
        const prevLast = state.lastMoodUpdate;
        const epoch = state.resetEpoch ?? 0;
        state.pendingExchange = state.pendingExchange.filter((e) => e.at < windowStart);
        state.lastMoodUpdate = { at: now, reason: PENDING_REASON };
        await store.set(agentId, state);
        return { ...cfg, exchange, drained, prevLast, epoch };
      });
      if (!planned) return;

      // Put the drained buffer back and roll back the debounce anchor when the update did not land.
      const restore = async (): Promise<void> => {
        await store.withAgentLock(agentId, async () => {
          const s = await store.get(agentId);
          // The target state was reset while inference was in flight (its epoch advanced) — its buffer
          // and debounce anchor were already cleared by the reset, so do NOT push the drained exchanges back.
          if ((s.resetEpoch ?? 0) !== planned.epoch) return;
          // Sort by timestamp before truncating: drained (recent) + pending (mixed old/new) are not in
          // time order, and slice(-50) would otherwise cut the newest entries off the front.
          const merged = [...planned.drained, ...s.pendingExchange].sort((a, b) => a.at - b.at);
          s.pendingExchange = merged.slice(-50);
          // Only roll back the debounce anchor if it is still our placeholder — a concurrent update may
          // have already committed a real result in the meantime, which we must not overwrite.
          if (s.lastMoodUpdate && s.lastMoodUpdate.reason === PENDING_REASON) {
            s.lastMoodUpdate = planned.prevLast;
          }
          await store.set(agentId, s);
        });
      };

      const timeoutMs = clamp(planned.timeoutMs, 1000, 60000);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let text = '';
      try {
        const res = await infer({
          agentId,
          message: `${EMOTION_DATA_GUARD}\n\n${planned.exchange}`,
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

      // Phase 2 (locked): write the model-defined growth rates AND sleepiness rate (read latest,
      // advance emotion decay and sleepiness to now with the OLD rate, then install the new rates),
      // serialized with the other agent-state writers. Advancing before installing the new rate keeps
      // every real-time minute integrated exactly once, at the rate that actually held during it.
      await store.withAgentLock(agentId, async () => {
        const fresh = await store.get(agentId);
        // Skip the stale apply if the target state was reset while inference was in flight (its epoch advanced).
        if ((fresh.resetEpoch ?? 0) !== planned.epoch) return;
        const categories = resolveAgentState(fresh, getConfig()).emotionCategories;
        const appliedAt = Date.now();
        const reason = `Auto emotion update (confidence ${Math.round(parsed.confidence)}%)`;
        // Advance decay to now (keeps the half-life decay continuous), then set the new growth rates.
        const adv = advanceEmotions(categories, fresh.emotions, fresh.updatedAt, appliedAt);
        fresh.emotions = adv.values;
        fresh.updatedAt = adv.updatedAt;
        fresh.emotionGrowth = parsed.growth;
        // Settle sleepiness to now under the previous rate, then let the new rate take effect from now on.
        const advE = advanceSleepiness(fresh, appliedAt);
        fresh.sleepiness = advE.sleepiness;
        fresh.sleepinessAt = advE.sleepinessAt;
        fresh.sleepinessRate = parsed.sleepinessRate;
        fresh.lastMoodUpdate = { at: appliedAt, reason };
        if (!Array.isArray(fresh.moodHistory)) fresh.moodHistory = [];
        fresh.moodHistory.unshift({ at: appliedAt, reason });
        await store.set(agentId, fresh);
      });
    } catch (error) {
      console.warn('psyche-flow: emotion update failed', error);
    }
  })();
}
