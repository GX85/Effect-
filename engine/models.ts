/**
 * Effect model line-up. Every Effect model is a named role backed by an ordered list of
 * provider models ("candidates"). The router tries them in order and skips any that is
 * rate-limited or down, so the free line keeps working when one provider runs dry.
 *
 * Candidate refs look like "provider:model-id". Override any line-up with an env var:
 *   EFFECT_MODEL_SPECTRUM="groq:some-model,openrouter:nvidia/nemotron-3-ultra-550b-a55b:free"
 */

export type Capability = 'tools' | 'vision' | 'audio' | 'video' | 'reasoning';

export type EffectModelId = 'spectrum' | 'iris' | 'lumen' | 'aurora' | 'local' | 'astrolabe' | 'compass' | 'spyglass';

export type EffectModel = {
  id: EffectModelId;
  name: string;
  tag: string;
  blurb: string;
  free: boolean;
  caps: Capability[];
  candidates: string[];
};

/** Free line: verified against the OpenRouter catalogue on 2026-12-12. */
const FREE: EffectModel[] = [
  {
    id: 'spectrum',
    name: 'Effect Spectrum',
    tag: 'Главная · бесплатно',
    blurb: 'Код, архитектура, планы и длинные агентные задачи. Контекст 1M токенов.',
    free: true,
    caps: ['tools', 'reasoning'],
    candidates: ['openrouter:nvidia/nemotron-3-ultra-550b-a55b:free', 'openrouter:nvidia/nemotron-3.5-super-vl:free', 'openrouter:openrouter/free'],
  },
  {
    id: 'iris',
    name: 'Effect Iris',
    tag: 'Зрение и дизайн · бесплатно',
    blurb: 'Видит скриншоты и макеты: дизайн, вёрстка по картинке, проверка интерфейса.',
    free: true,
    caps: ['tools', 'vision', 'video'],
    candidates: ['openrouter:nvidia/nemotron-3.5-super-vl:free', 'openrouter:google/gemma-4-31b-it:free', 'openrouter:google/gemma-4-26b-a4b-it:free'],
  },
  {
    id: 'lumen',
    name: 'Effect Lumen',
    tag: 'Быстрая · бесплатно',
    blurb: 'Мгновенные ответы, мелкие правки, названия, сводки.',
    free: true,
    caps: ['tools'],
    candidates: ['openrouter:nvidia/nemotron-3.5-lightning:free', 'openrouter:google/gemma-4-26b-a4b-it:free', 'openrouter:openrouter/free'],
  },
  {
    id: 'aurora',
    name: 'Effect Aurora',
    tag: 'Мультимодальная · бесплатно',
    blurb: 'Текст, картинки, аудио, видео и файлы в одном запросе.',
    free: true,
    caps: ['tools', 'vision', 'audio', 'video'],
    candidates: ['openrouter:meta/muse-ember-1.1:free', 'openrouter:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'],
  },
  {
    id: 'local',
    name: 'Effect Local',
    tag: 'На вашем сервере · без лимитов',
    blurb: 'Открытая модель через Ollama на вашем железе. Код и данные не покидают сервер.',
    free: true,
    caps: ['tools'],
    candidates: ['ollama:' + (process.env.OLLAMA_MODEL || 'qwen3-coder')],
  },
];

/** Pro line: only when the owner adds their own Anthropic key. */
const PRO: EffectModel[] = [
  { id: 'astrolabe', name: 'Effect Astrolabe', tag: 'Pro · свой ключ', blurb: 'Самая мощная для больших проектов.', free: false, caps: ['tools', 'vision', 'reasoning'], candidates: ['anthropic:' + (process.env.EFFECT_MODEL_ASTROLABE || 'claude-opus-5-5')] },
  { id: 'compass', name: 'Effect Compass', tag: 'Pro · свой ключ', blurb: 'Баланс скорости и качества.', free: false, caps: ['tools', 'vision', 'reasoning'], candidates: ['anthropic:' + (process.env.EFFECT_MODEL_COMPASS || 'claude-sonnet-5-5')] },
  { id: 'spyglass', name: 'Effect Spyglass', tag: 'Pro · свой ключ', blurb: 'Быстрая и дешёвая.', free: false, caps: ['tools', 'vision'], candidates: ['anthropic:' + (process.env.EFFECT_MODEL_SPYGLASS || 'claude-haiku-5-5')] },
];

export function lineup(env: Record<string, string | undefined> = process.env): EffectModel[] {
  return [...FREE, ...PRO].map((m) => {
    const override = env['EFFECT_MODEL_' + m.id.toUpperCase()];
    // The Pro lines keep their documented single-model env vars (EFFECT_MODEL_ASTROLABE=claude-…).
    if (override && override.includes(':')) return { ...m, candidates: override.split(',').map((s) => s.trim()).filter(Boolean) };
    return m;
  });
}

export const DEFAULT_MODEL: EffectModelId = 'spectrum';
export const VISION_MODEL: EffectModelId = 'iris';
export const FAST_MODEL: EffectModelId = 'lumen';

export function findModel(id: string, env?: Record<string, string | undefined>): EffectModel | undefined {
  return lineup(env).find((m) => m.id === id);
}

/** A raw "provider:model" ref, also accepted wherever an Effect model id is. */
export function isRawRef(ref: string): boolean {
  return /^[a-z]+:.+/.test(ref) && !findModel(ref);
}
