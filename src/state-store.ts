/**
 * openclaw-psyche-flow — agent-state persistence wrapper (openKeyedStoreV2).
 *
 * Agent-state key = `agent:<agentId>`; an in-memory cache avoids re-reading disk every turn;
 * writes are best-effort with a timeout fallback, and never throw, so a host state-API failure
 * cannot take down the injection main path.
 */
import { defaultAgentState, sanitizeAgentState, hasRun, markRun } from './state.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';
import { noopLog, type Logger } from './log.js';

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

/** Poll until `busy()` is false or the deadline passes; shared by flush/flushAll/commit. */
async function waitForIdle(busy: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (busy() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Cached agent-state accessor. */
export class AgentStateStore {
  private readonly backend: AgentStoreBackend;
  private readonly cache = new Map<string, AgentState>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly pending = new Map<string, AgentState>();
  private readonly writing = new Set<string>();
  /** In-flight register per key (including a write that already timed out but is still settling). */
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly writeTimeoutMs: number;
  private readonly getTemplate?: () => ResolvedConfig | null | undefined;
  private readonly log: Logger;

  constructor(
    backend: AgentStoreBackend,
    getTemplate?: () => ResolvedConfig | null | undefined,
    writeTimeoutMs = WRITE_TIMEOUT_MS,
    log: Logger = noopLog,
  ) {
    this.backend = backend;
    this.getTemplate = getTemplate;
    this.writeTimeoutMs = writeTimeoutMs;
    this.log = log;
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
      this.log.warn(`state lookup failed; using defaults: ${error instanceof Error ? error.message : String(error)}`);
      state = defaultAgentState(agentId, this.getTemplate?.());
    }
    // Backfill agentId so the read state is self-consistent with its store key.
    if (!state.agentId) state.agentId = agentId;
    this.cachePut(key, state);
    return state;
  }

  /**
   * Write agent state: update the cache synchronously (the cache is always authoritative), then enqueue a
   * background persist and return immediately — it never awaits the backend, so a slow or hung backend
   * cannot add user-visible latency to before_prompt_build / agent_end. Persistence is single-flight per
   * key with coalescing (only the newest value is written) and a per-write timeout that self-heals a hung
   * register by moving on to the next value.
   */
  async set(agentId: string, state: AgentState): Promise<void> {
    const key = agentKeyOf(agentId);
    const cleaned = sanitizeAgentState(state);
    if (!cleaned.agentId) cleaned.agentId = agentId;
    this.cachePut(key, cleaned);
    this.pending.set(key, cleaned);
    this.kick(key);
  }

  /** Start the per-key persist loop if it is not already running. */
  private kick(key: string): void {
    if (this.writing.has(key)) return;
    this.writing.add(key);
    void this.drain(key);
  }

  /**
   * Persist the newest value for a key until no newer value is pending. Writes are strictly serialized
   * per key: before submitting the next value, drain awaits the previous in-flight register (bounded by
   * writeTimeoutMs), so a slow-but-alive orphan cannot complete out of order and overwrite a newer value.
   * A genuinely hung orphan exceeds that wait and is left behind (self-healing); the in-flight write is
   * still tracked so flushAll can await it.
   */
  private async drain(key: string): Promise<void> {
    try {
      let value = this.pending.get(key);
      while (value !== undefined) {
        // Wait for the previous in-flight write to settle before submitting the next (bounded), so a
        // timed-out orphan cannot finish after a newer value and overwrite it.
        const prev = this.inFlight.get(key);
        if (prev) {
          await Promise.race([prev, new Promise<void>((resolve) => setTimeout(resolve, this.writeTimeoutMs))]);
        }
        this.pending.delete(key);
        const tracked = this.trackRegister(key, value);
        this.inFlight.set(key, tracked);
        // Single-write timeout: move on without waiting for `tracked`, but it stays in inFlight so
        // flush/flushAll (and the next value's prev-wait) can still await it.
        await Promise.race([tracked, new Promise<void>((resolve) => setTimeout(resolve, this.writeTimeoutMs))]);
        value = this.pending.get(key);
      }
    } finally {
      this.writing.delete(key);
      if (this.pending.has(key)) this.kick(key);
    }
  }

  /** Submit one write and return a Promise that removes itself from inFlight once settled (still the latest). */
  private trackRegister(key: string, value: AgentState): Promise<void> {
    let tracked!: Promise<void>;
    tracked = this.backend.register(key, value)
      .catch((error: unknown) => {
        this.log.error(`state persist failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (this.inFlight.get(key) === tracked) this.inFlight.delete(key);
      });
    return tracked;
  }

  /**
   * Wait until the agent's pending writes have settled (bounded by timeoutMs, default WRITE_TIMEOUT_MS).
   * Useful for graceful shutdown and tests; never throws.
   */
  async flush(agentId: string, timeoutMs = WRITE_TIMEOUT_MS): Promise<void> {
    const key = agentKeyOf(agentId);
    await waitForIdle(
      () => this.writing.has(key) || this.pending.has(key) || this.inFlight.has(key),
      timeoutMs,
    );
  }

  /**
   * Wait until every agent's pending writes have settled (bounded by timeoutMs). This is the graceful-
   * shutdown path: since set() is fire-and-forget, the very last write before the process exits can
   * otherwise be lost — flushAll gives the in-flight drain loops a chance to finish. Never throws.
   */
  async flushAll(timeoutMs = WRITE_TIMEOUT_MS): Promise<void> {
    await waitForIdle(
      () => this.writing.size > 0 || this.pending.size > 0 || this.inFlight.size > 0,
      timeoutMs,
    );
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

  /**
   * Atomic read-modify-write for an agent: read the latest state, pass it to `fn` (which mutates it
   * in place and returns a result), then persist it — all serialized under the same per-agent lock the
   * hooks use, so tool writes cannot interleave with hook writes. If `fn` throws, the state is NOT
   * persisted and the error propagates. Returns fn's result.
   */
  async mutate<T>(agentId: string, fn: (state: AgentState) => Promise<T> | T): Promise<T> {
    return this.withAgentLock(agentId, async () => {
      const state = await this.get(agentId);
      const result = await fn(state);
      await this.set(agentId, state);
      return result;
    });
  }

  /**
   * 1.0: atomically claim a runId under the per-agent lock. Returns true only for the first claim, so the
   * caller can skip duplicate agent_end dispatches. The marker lives in AgentState.recentRuns and is
   * persisted, so the guarantee survives a process restart.
   */
  async claimRun(agentId: string, runId: unknown): Promise<boolean> {
    if (typeof runId !== 'string' || runId === '') return true; // no id → always process
    return this.withAgentLock(agentId, async () => {
      const state = await this.get(agentId);
      if (hasRun(state, runId)) return false;
      await this.set(agentId, markRun(state, runId));
      return true;
    });
  }

  /**
   * 1.0: replace an agent's state under the lock and WAIT for the persist to settle (bounded). Used by
   * agent_end so a completed turn's fatigue/friction accrual is durable before the hook returns.
   */
  async commit(agentId: string, next: AgentState): Promise<void> {
    await this.withAgentLock(agentId, async () => {
      await this.set(agentId, next);
      await this.flush(agentId, this.writeTimeoutMs);
    });
  }
}
