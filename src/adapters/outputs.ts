/**
 * PsycheFlow 1.0 — pluggable output adapters.
 *
 * An adapter is a named, independently testable function from a host message list to normalized
 * OutputCounts. The registry tries adapters in order and, per message, uses the first one that recognizes
 * it — adding a host means adding one adapter, not editing core logic.
 */
import type { OutputCounts } from '../core/index.js';

const ZERO_COUNTS: Readonly<OutputCounts> = Object.freeze({
  textLength: 0, voiceChars: 0, stickerCount: 0, mediaCount: 0,
});

export interface OutputAdapter {
  /** Unique name, reported by config_query. */
  name: string;
  /** Return true when this adapter can interpret the message. */
  recognizes(message: Record<string, unknown>): boolean;
  /** Extract counts for a single recognized message. */
  extract(message: Record<string, unknown>): OutputCounts;
}

const zero = (): OutputCounts => ({ ...ZERO_COUNTS });

/** Best-effort plain text from an arbitrary content tree (shared helper for adapters). */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (content && typeof content === 'object') {
    const o = content as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (Array.isArray(o.content)) return textOf(o.content);
  }
  return '';
}

/** Count sticker-send tool calls in a content tree; search/upload helpers are not sends. */
export function countStickers(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const p = part as Record<string, unknown>;
    const type = typeof p.type === 'string' ? p.type : '';
    if (type !== 'tool_use' && type !== 'toolCall' && type !== 'tool_call') continue;
    const name = typeof p.name === 'string' ? p.name : '';
    if (/sticker/i.test(name)) n += 1;
  }
  return n;
}

/**
 * OpenClaw adapter: recognizes assistant messages carrying OpenClaw delivery metadata or tool_use content.
 * Voice is detected by audioAsVoice / tts.text / spokenText; its spoken text is billed as voice only.
 * Stickers and other media are counted independently on the same message. Media are the items in
 * delivery.mediaUrls beyond any already-voice delivery.
 */
export const openClawAdapter: OutputAdapter = {
  name: 'openclaw-2026.11',
  recognizes(m) {
    if (m.role !== 'assistant') return false;
    const delivery = m.openclawDelivery ?? m.delivery;
    return (delivery !== null && typeof delivery === 'object' && !Array.isArray(delivery))
      || Array.isArray(m.content) || typeof m.spokenText === 'string';
  },
  extract(m) {
    const out = zero();
    const delivery = (m.openclawDelivery ?? m.delivery);
    const d = (delivery && typeof delivery === 'object' && !Array.isArray(delivery))
      ? delivery as Record<string, unknown> : {};
    const tts = (d.tts && typeof d.tts === 'object' && !Array.isArray(d.tts))
      ? d.tts as Record<string, unknown> : {};
    const ttsText = typeof tts.text === 'string' ? tts.text : '';
    const spokenText = typeof m.spokenText === 'string' ? m.spokenText : '';
    const isVoice = d.audioAsVoice === true || ttsText !== '' || spokenText !== '';

    if (isVoice) {
      // Prefer the explicit spoken transcript; fall back to content text only when none is present.
      const transcript = ttsText || spokenText || textOf(m.content);
      out.voiceChars = [...transcript].length;
    } else {
      out.textLength = [...textOf(m.content)].length;
    }

    out.stickerCount = countStickers(m.content);
    const mediaUrls = Array.isArray(d.mediaUrls) ? d.mediaUrls : [];
    // Media and stickers are independent; a message may carry both and both are billed.
    if (!isVoice) out.mediaCount = mediaUrls.length;
    return out;
  },
};

/** Generic adapter: any assistant message with text content, no host-specific metadata. */
export const genericAdapter: OutputAdapter = {
  name: 'generic-text',
  recognizes(m) { return m.role === 'assistant'; },
  extract(m) {
    const out = zero();
    out.stickerCount = countStickers(m.content);
    if (out.stickerCount === 0) out.textLength = [...textOf(m.content)].length;
    return out;
  },
};

/** Built-in registry, most specific first. */
export const DEFAULT_ADAPTERS: readonly OutputAdapter[] = Object.freeze([openClawAdapter, genericAdapter]);

/** Extract normalized counts from a host message list. Never throws. */
export function extractOutputs(messages: unknown, adapters: readonly OutputAdapter[] = DEFAULT_ADAPTERS): OutputCounts {
  const total = zero();
  const list = Array.isArray(messages) ? messages : [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const m = raw as Record<string, unknown>;
    const adapter = adapters.find((a) => {
      try { return a.recognizes(m); } catch { return false; }
    });
    if (!adapter) continue;
    let counts: OutputCounts;
    try { counts = adapter.extract(m); } catch { continue; }
    total.textLength += counts.textLength;
    total.voiceChars += counts.voiceChars;
    total.stickerCount += counts.stickerCount;
    total.mediaCount += counts.mediaCount;
  }
  return total;
}
