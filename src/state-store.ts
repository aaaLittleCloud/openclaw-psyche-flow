/**
 * openclaw-psyche-flow — agent-state persistence wrapper (openKeyedStoreV2).
 *
 * Agent-state key = `agent:<agentId>`; an in-memory cache avoids re-reading disk every turn;
 * writes are best-effort with a timeout fallback, and never throw, so a host state-API failure
 * cannot take down the injection main path.
 */
import { defaultAgentState, sanitizeAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';

/** Agent-state store key prefix. */
export const AGENT_KEY_PREFIX = 'agent:';
/** Per-agent write timeout (ms); on timeout the write degrades to background and doesn't block the caller. */
const WRITE_TIMEOUT_MS = 1500;
/** Cache cap (approximate LRU: evict the oldest half when exceeded). */
const CACHE_MAX = 64;

/** Minimal interface compatible with api.runtime.state.openKeyedStoreV2<T>. */
export interface KeyedStoreBackend<T> {
  lookup(key: string): Promise<T | undefined>;
  register(key: string, value: T): Promise<void>;
  registerIfAbsent(key: string, value: T): Promise<boolean>;
}

export type AgentStoreBackend = KeyedStoreBackend<AgentState>;

export function agentKeyOf(agentId: unknown): string {
  return `${AGENT_KEY_PREFIX}${String(agentId ?? '')}`;
}

/** Cached agent-state accessor. */
export class AgentStateStore {
  private readonly backend: AgentStoreBackend;
  private readonly cache = new Map<string, AgentState>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly getTemplate?: () => ResolvedConfig | null | undefined;

  constructor(backend: AgentStoreBackend, getTemplate?: () => ResolvedConfig | null | undefined) {
    this.backend = backend;
    this.getTemplate = getTemplate;
  }

  /** Synchronous cache read (dedicated to the before_prompt_build injection path); returns undefined on miss. */
  peek(agentId: string): AgentState | undefined {
    return this.cache.get(agentKeyOf(agentId));
  }

  /** Read agent state: cache or store; no record → default state (not persisted). */
  async get(agentId: string): Promise<AgentState> {
    const key = agentKeyOf(agentId);
    const cached = this.cache.get(key);
    if (cached) return cached;
    let state: AgentState;
    try {
      const raw = await this.backend.lookup(key);
      state = raw ? sanitizeAgentState(raw) : defaultAgentState(agentId, this.getTemplate?.());
    } catch (error) {
      console.warn('psyche-flow: state lookup failed; using defaults', error);
      state = defaultAgentState(agentId, this.getTemplate?.());
    }
    // Symmetric with set: backfill agentId (legacy data may miss/empty it) so the read state is self-consistent.
    if (!state.agentId) state.agentId = agentId;
    this.cachePut(key, state);
    return state;
  }

  /** Write agent state: update cache then best-effort persist; on timeout degrade to background write. */
  async set(agentId: string, state: AgentState): Promise<void> {
    const key = agentKeyOf(agentId);
    const cleaned = sanitizeAgentState(state);
    if (!cleaned.agentId) cleaned.agentId = agentId;
    this.cachePut(key, cleaned);
    try {
      await Promise.race([
        this.backend.register(key, cleaned),
        new Promise((_resolve) => setTimeout(() => _resolve('timeout'), WRITE_TIMEOUT_MS)),
      ]);
    } catch (error) {
      // Persist failure is only diagnosed, never rethrown (the cache is already updated, this turn still works).
      console.warn('psyche-flow: state persist failed', error);
    }
  }

  private cachePut(key: string, value: AgentState): void {
    if (this.cache.size >= CACHE_MAX && !this.cache.has(key)) {
      // Approximate LRU: evict the oldest half.
      const keys = [...this.cache.keys()].slice(0, Math.ceil(CACHE_MAX / 2));
      for (const k of keys) this.cache.delete(k);
    }
    this.cache.set(key, value);
  }

  /**
   * Per-agent-key read-modify-write serialization lock: inside fn you can safely get→modify→set
   * without interleaving with concurrent operations on the same key. A failed previous operation
   * does not block the next (the tail swallows errors); returns fn's Promise result.
   * After the tail settles, if it is still the newest chain it removes itself from locks, so
   * locks never only grow.
   */
  async withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const key = agentKeyOf(agentId);
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }
}
