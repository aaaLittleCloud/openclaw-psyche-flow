/**
 * openclaw-psyche-flow — 语音输出概率（voiceOutput）。
 *
 * 当 voiceOutput 开启时，根据情绪分布与困倦感计算「发送语音」的倾向概率，注入提示词引导模型。
 * 数学模型（无常数项、无分段，类似回归曲线）：p = Σ w_i · x_i^{p_i}，clamp 0..1。
 * 幂次（次数）改变变化速率——平方使「非常开心 / 伤心 / 很累」才明显升高，平时接近 0。
 * 自变量均在 [0,1]（情绪占比；困倦感归一化 /100）。纯函数，绝不 throw。
 */
import { clamp } from './utils.js';
import { normalizeEmotions, type EmotionMap } from './emotions.js';

/** 幂次（次数）：改变各变量的变化速率。 */
const POWER_JOY = 2;
const POWER_SADNESS = 2;
const POWER_SLEEPINESS = 2;

/** 权重：各变量对概率的加权系数。 */
const WEIGHT_JOY = 0.8;
const WEIGHT_SADNESS = 0.7;
const WEIGHT_SLEEPINESS = 0.7;

/**
 * 语音概率：p = 0.8·joy² + 0.7·sadness² + 0.7·(sleepiness/100)²，clamp 0..1。
 * 返回 [0,1]（调用方转百分比展示）。非常开心、伤心或很累时显著升高。
 */
export function voiceProbability(emotions: unknown, sleepiness: unknown): number {
  const dist = normalizeEmotions(emotions) as EmotionMap;
  const joy = dist.joy;
  const sadness = dist.sadness;
  const s = clamp(Number(sleepiness), 0, 100) / 100;
  const p =
    WEIGHT_JOY * Math.pow(joy, POWER_JOY) +
    WEIGHT_SADNESS * Math.pow(sadness, POWER_SADNESS) +
    WEIGHT_SLEEPINESS * Math.pow(s, POWER_SLEEPINESS);
  return clamp(p, 0, 1);
}

/**
 * 语音引导句：给出「发送语音消息的概率」与倾向类型（哪个因素占主导）。
 * 主导因素判定用同一组权重与幂次（与 voiceProbability 一致）；概率很低时说明通常用文字。
 */
export function voiceInstruction(emotions: unknown, sleepiness: unknown): string {
  const p = voiceProbability(emotions, sleepiness);
  const percent = Math.round(p * 100);
  const dist = normalizeEmotions(emotions) as EmotionMap;
  const joy = dist.joy;
  const sadness = dist.sadness;
  const s = clamp(Number(sleepiness), 0, 100) / 100;

  const joyScore = WEIGHT_JOY * Math.pow(joy, POWER_JOY);
  const sadnessScore = WEIGHT_SADNESS * Math.pow(sadness, POWER_SADNESS);
  const sleepScore = WEIGHT_SLEEPINESS * Math.pow(s, POWER_SLEEPINESS);
  const max = Math.max(joyScore, sadnessScore, sleepScore);

  let tendency: string;
  if (max === joyScore && joyScore > 0.02) tendency = '你现在心情很好，更倾向于用语音分享';
  else if (max === sadnessScore && sadnessScore > 0.02) tendency = '你现在有些难过，更倾向于用语音倾诉';
  else if (max === sleepScore && sleepScore > 0.02) tendency = '你现在比较困，更倾向于发简短的语音';
  else tendency = '你现在情绪平稳、精神尚可，通常用文字回复';

  return `你发送语音消息的概率约为 ${percent}%。${tendency}。`;
}
