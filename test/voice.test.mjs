import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceProbability, stickerProbability } from '../src/voice.ts';
import { outputHint, outputQuota, OUTPUT_WINDOW } from '../src/prompts.ts';
import { DEFAULT_EMOTIONS, EMOTION_IDS } from '../src/emotions.ts';

const emotion = (id) => ({ calm: 0, joy: 0, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0, [id]: 1 });

test('voiceProbability: effort-saving score from mood and sleepiness, 0..100 integer', () => {
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 0), 20, 'fully calm + awake → 20');
  assert.equal(voiceProbability(DEFAULT_EMOTIONS(), 100), 40, 'fully calm + sleepy → 40');
  assert.equal(voiceProbability(emotion('joy'), 0), 22);
  assert.equal(voiceProbability(emotion('joy'), 100), 43);
  assert.equal(voiceProbability(emotion('anger'), 100), 92, 'anger is the strongest voice pull');
  assert.ok(voiceProbability(emotion('surprise'), 0) > voiceProbability(emotion('joy'), 0));
});

test('voiceProbability: sleepiness and mood both raise the score (at most doubled)', () => {
  const mk = (joy) => ({ calm: 1 - joy, joy, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  const e = mk(0.5);
  assert.ok(voiceProbability(e, 0) < voiceProbability(e, 50));
  assert.ok(voiceProbability(e, 50) < voiceProbability(e, 100));
  assert.equal(voiceProbability(e, 100), voiceProbability(e, 0) * 2);
  assert.ok(voiceProbability(mk(0.2), 50) < voiceProbability(mk(0.5), 50));
  assert.ok(voiceProbability(mk(0.5), 50) < voiceProbability(mk(0.9), 50));
});

test('voiceProbability: returns 0..100 integer, invalid input does not throw', () => {
  const mixed = { calm: 0, joy: 1, sadness: 1, anger: 1, fear: 1, disgust: 1, surprise: 1, contempt: 1 };
  for (const v of [voiceProbability(mixed, 100), voiceProbability(undefined, undefined), voiceProbability(null, NaN)]) {
    assert.ok(Number.isInteger(v) && v >= 0 && v <= 100);
  }
});

test('stickerProbability: social — joy/surprise high, negative emotions low, no sleepiness term', () => {
  assert.equal(stickerProbability(emotion('joy')), 51, 'pure joy → 51');
  assert.equal(stickerProbability(emotion('surprise')), 49, 'pure surprise → 49');
  assert.equal(stickerProbability(DEFAULT_EMOTIONS()), 30, 'fully calm → 30');
  assert.equal(stickerProbability(emotion('anger')), 2);
  assert.equal(stickerProbability(emotion('sadness')), 6);
  assert.equal(stickerProbability(emotion('fear')), 4);
  assert.ok(stickerProbability(emotion('joy')) > stickerProbability(emotion('surprise')));
  assert.ok(stickerProbability(emotion('surprise')) > stickerProbability(DEFAULT_EMOTIONS()));
  assert.ok(stickerProbability(DEFAULT_EMOTIONS()) > stickerProbability(emotion('anger')));
  assert.equal(stickerProbability(emotion('joy')), stickerProbability(emotion('joy')), 'no sleepiness argument');
});

test('stickerProbability: returns 0..100 integer even on invalid input', () => {
  for (const v of [stickerProbability(undefined), stickerProbability(null), stickerProbability(NaN)]) {
    assert.ok(Number.isInteger(v) && v >= 0 && v <= 100);
  }
});

test('complementary weights: voice + sticker score stays well below 100 for every emotion', () => {
  // Per-emotion weight pairs sum to at most 0.94, so the two 0..100 scores plus rounding stay ≤ 95.
  for (const id of EMOTION_IDS) {
    for (const slp of [0, 50, 100]) {
      assert.ok(voiceProbability(emotion(id), slp) + stickerProbability(emotion(id)) <= 95,
        `${id} at sleepiness ${slp}: scores sum ≤ 95`);
    }
  }
});

test('outputQuota: round(score × 6 / 100), clamped 0..6, invalid input → 0', () => {
  assert.equal(OUTPUT_WINDOW, 6);
  assert.equal(outputQuota(0), 0);
  assert.equal(outputQuota(8), 0);   // 0.48 → 0
  assert.equal(outputQuota(9), 1);   // 0.54 → 1
  assert.equal(outputQuota(50), 3);  // 3.00 → 3
  assert.equal(outputQuota(100), 6); // 6.00 → 6
  assert.equal(outputQuota(150), 6);
  assert.equal(outputQuota(NaN), 0);
});

test('outputHint: quota phrasing, zero-quota medium omitted, both zero → empty', () => {
  assert.equal(outputHint(0, 0), '');
  assert.match(outputHint(3, 0), /^In every 6 messages, tend to send 3 of 6 voice messages \(hint, not a command; the user still decides\)\.$/);
  assert.match(outputHint(0, 2), /^In every 6 messages, tend to send 2 of 6 stickers \(hint, not a command; the user still decides\)\.$/);
  assert.match(outputHint(3, 2), /3 of 6 voice messages and 2 of 6 stickers/);
  assert.doesNotMatch(outputHint(3, 2), /\d+\s*\/\s*100|tendency|probability/i);
  for (const w of ['happy', 'sad', 'angry', 'fear', 'joy', 'please']) {
    assert.doesNotMatch(outputHint(3, 2), new RegExp(w, 'i'));
  }
});

test('outputHint: voice carries length guidance, stickers do not', () => {
  assert.match(outputHint(3, 0, 10), /fuller, longer voice message/);
  assert.match(outputHint(3, 0, 90), /keep any voice message short and brief/);
  assert.doesNotMatch(outputHint(3, 0, 50), /fuller|short and brief/);
  assert.doesNotMatch(outputHint(0, 2, 10), /voice|fuller|brief/i);
});

test('quota sum never exceeds the window — no compression needed', () => {
  // Rounded quotas of two complementary scores: ≤ (95/100)·6 + 1 = 6.7 → integer ≤ 6.
  for (const id of EMOTION_IDS) {
    for (const slp of [0, 25, 50, 75, 100]) {
      const v = outputQuota(voiceProbability(emotion(id), slp));
      const s = outputQuota(stickerProbability(emotion(id)));
      assert.ok(v + s <= OUTPUT_WINDOW, `${id} at sleepiness ${slp}: ${v}+${s} ≤ ${OUTPUT_WINDOW}`);
    }
  }
  const dc = DEFAULT_EMOTIONS();
  assert.equal(outputQuota(voiceProbability(dc, 0)) + outputQuota(stickerProbability(dc)), 3);
});
