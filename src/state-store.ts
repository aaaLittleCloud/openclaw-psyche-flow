/**
 * openclaw-psyche-flow — 会话态持久化封装（openKeyedStoreV2）。
 *
 * 会话态键 = `session:<sessionKey>`；内存缓存避免每轮重复读盘；写盘 best-effort + 超时降级，
 * 绝不 throw，避免宿主状态 API 异常拖垮注入主链路。
 */
import { defaultSessionState, sanitizeSessionState } from './state.js';
import type { SessionState } from './types.js';
import type { ResolvedConfig } from './config.js';

/** 会话态存储键前缀。 */
export const SESSION_KEY_PREFIX = 'session:';
/** 单会话写盘超时（毫秒），超时降级为后台继续写，不阻塞调用方。 */
const WRITE_TIMEOUT_MS = 1500;
/** 缓存上限（LRU 近似：超出时清空最旧一半）。 */
const CACHE_MAX = 64;

/** 与 api.runtime.state.openKeyedStoreV2<T> 相容的最小接口。 */
export interface KeyedStoreBackend<T> {
  lookup(key: string): Promise<T | undefined>;
  register(key: string, value: T): Promise<void>;
  registerIfAbsent(key: string, value: T): Promise<boolean>;
}

export type SessionStoreBackend = KeyedStoreBackend<SessionState>;

export function sessionKeyOf(sessionKey: unknown): string {
  return `${SESSION_KEY_PREFIX}${String(sessionKey ?? '')}`;
}

/** 带缓存的会话态存取器。 */
export class SessionStateStore {
  private readonly backend: SessionStoreBackend;
  private readonly cache = new Map<string, SessionState>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly getTemplate?: () => ResolvedConfig | null | undefined;

  constructor(backend: SessionStoreBackend, getTemplate?: () => ResolvedConfig | null | undefined) {
    this.backend = backend;
    this.getTemplate = getTemplate;
  }

  /** 同步读取缓存（before_prompt_build 注入链路专用）；未命中返回 undefined。 */
  peek(sessionKey: string): SessionState | undefined {
    return this.cache.get(sessionKeyOf(sessionKey));
  }

  /** 读取会话态：命中缓存或 store；无记录 → 默认态（不落盘）。 */
  async get(sessionKey: string): Promise<SessionState> {
    const key = sessionKeyOf(sessionKey);
    const cached = this.cache.get(key);
    if (cached) return cached;
    let state: SessionState;
    try {
      const raw = await this.backend.lookup(key);
      state = raw ? sanitizeSessionState(raw) : defaultSessionState(sessionKey, this.getTemplate?.());
    } catch (error) {
      console.warn('psyche-flow: state lookup failed; using defaults', error);
      state = defaultSessionState(sessionKey, this.getTemplate?.());
    }
    this.cachePut(key, state);
    return state;
  }

  /** 写会话态：更新缓存后 best-effort 落盘，超时降级为后台继续写。 */
  async set(sessionKey: string, state: SessionState): Promise<void> {
    const key = sessionKeyOf(sessionKey);
    const cleaned = sanitizeSessionState(state);
    if (!cleaned.sessionId) cleaned.sessionId = sessionKey;
    this.cachePut(key, cleaned);
    try {
      await Promise.race([
        this.backend.register(key, cleaned),
        new Promise((_resolve) => setTimeout(() => _resolve('timeout'), WRITE_TIMEOUT_MS)),
      ]);
    } catch (error) {
      // 写盘失败只诊断，不向上抛（缓存已更新，本轮注入仍可用）。
      console.warn('psyche-flow: state persist failed', error);
    }
  }

  private cachePut(key: string, value: SessionState): void {
    if (this.cache.size >= CACHE_MAX && !this.cache.has(key)) {
      // 近似 LRU：删除最早插入的一半
      const keys = [...this.cache.keys()].slice(0, Math.ceil(CACHE_MAX / 2));
      for (const k of keys) this.cache.delete(k);
    }
    this.cache.set(key, value);
  }

  /**
   * 同一会话键的读-改-写串行锁：fn 内可安全 get→改→set，不会被同键的并发操作交错覆盖。
   * 前一次操作失败不阻断后续（链尾吞错）；返回 fn 的 Promise 结果。
   */
  async withSessionLock<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const key = sessionKeyOf(sessionKey);
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(key, run.then(() => undefined, () => undefined));
    return run;
  }
}
