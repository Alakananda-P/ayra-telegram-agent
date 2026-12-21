/** Old ids per family. State stores only these (plus an optional family), so a rolled-back
 * version still accepts state.json; the newest model of the family is resolved at run time. */
export const MODELS = { fable: 'claude-fable-5-1', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' } as const;

export interface BrainModelSpec {
  id: string;
  label: string;
  provider: 'openai' | 'perplexity' | 'minimax';
  cliModel: string;
  fast?: boolean;
  reasoningEffort?: boolean;
}

/** Curated OpenAI + Perplexity models available through the Claude Code bridge. */
export const BRAIN_MODELS: readonly BrainModelSpec[] = Object.freeze([
  { id: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'perplexity', cliModel: 'claude-sonnet-5-5', reasoningEffort: true },
  { id: 'anthropic/claude-fable-5-2', label: 'Claude Fable 5.2', provider: 'perplexity', cliModel: 'claude-fable-5-2', reasoningEffort: true },
  { id: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', provider: 'openai', cliModel: 'claude-opus-5-5', fast: true, reasoningEffort: true },
  { id: 'gpt-6.2-astra', label: 'GPT 6.2 Astra', provider: 'openai', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'gpt-6.1-terra', label: 'GPT 6.1 Terra', provider: 'openai', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'gpt-6-luna', label: 'GPT 6 Luna', provider: 'openai', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'google/gemini-4-argon', label: 'Gemini 4 Argon', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'google/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'google/gemini-4-carbon', label: 'Gemini 4 Carbon', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'perplexity/deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: false },
  { id: 'perplexity/glm-5.3-flash', label: 'GLM 5.3 Flash', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'perplexity/kimi-k3', label: 'Kimi K3', provider: 'perplexity', cliModel: 'claude-opus-5-5', reasoningEffort: true },
]);

const BRAIN_MAP = new Map(BRAIN_MODELS.map(m => [m.id, m]));
export const DEFAULT_BRAIN_MODEL = 'anthropic/claude-opus-5-5';
export const AYRA_MODELS = [
  { id: DEFAULT_BRAIN_MODEL, label: 'Opus 5.5', profile: 'full', maxEffort: 'max' },
  { id: 'openai/gpt-6.3-astra', label: 'GPT 6.3 Astra (unverified)', profile: 'full', maxEffort: 'xhigh' },
  { id: 'openai/gpt-6.1-terra', label: 'GPT 6.1 Terra (unverified)', profile: 'compact', maxEffort: 'high' },
  { id: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (unverified)', profile: 'compact', maxEffort: 'high' },
  { id: 'deepseek/deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro (unverified)', profile: 'small', maxEffort: null },
] as const;
export function isAyraModel(id: string): boolean { return AYRA_MODELS.some(m => m.id === id); }

/** Second Brain: MiniMax models (dispatched through MiniMaxBridge with rotating backup keys). */
export const MINIMAX_BRAIN_MODELS: readonly BrainModelSpec[] = Object.freeze([
  { id: 'MiniMax-M4', label: 'MiniMax M4', provider: 'minimax', cliModel: 'claude-opus-5-5', reasoningEffort: true },
  { id: 'MiniMax-M3.1-Flash', label: 'MiniMax M3.1 Flash', provider: 'minimax', cliModel: 'claude-sonnet-5-5', fast: true, reasoningEffort: true },
]);
const MINIMAX_MAP = new Map(MINIMAX_BRAIN_MODELS.map(m => [m.id, m]));
export const DEFAULT_MINIMAX_MODEL = 'MiniMax-M4';
const LEGACY_CLAUDE_IDS = new Set(['claude-fable-5-1', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']);

/** Ids of the removed non-Claude models (Gemini, Gemma, Grok, MiniMax, GPT and DeepSeek, plus the
 * OpenRouter Claude fallbacks). Frozen for validation only: old state.json settings and saved tasks may
 * still carry them, and rejecting them would quarantine that state. They never run; claudeSettings()
 * turns them into the default Claude model. */
export const LEGACY_EXTERNAL_MODELS: readonly string[] = Object.freeze([
  'gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemma-4-31b-it', 'grok-4.7', 'MiniMax-M3', 'MiniMax-M3.1-Flash',
  'openai/gpt-6.2-sol', 'deepseek/deepseek-v4.1-flash-1017',
  'anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-fable-5.2', 'anthropic/claude-opus-latest', 'google/gemma-4-31b-it:free',
]);
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof EFFORTS[number];
export interface AgentSettings { model: string; effort: Effort; fast: boolean; family?: string }
export function isLegacyExternalModel(id: string): boolean { return LEGACY_EXTERNAL_MODELS.includes(id); }
export function brainModelSpec(id: string): BrainModelSpec | undefined { return BRAIN_MAP.get(id) ?? MINIMAX_MAP.get(id); }
export function isBrainModel(id: string): boolean { return BRAIN_MAP.has(id); }
export function isMiniMaxBrainModel(id: string): boolean { return MINIMAX_MAP.has(id); }
export function isOpenAiBrainModel(id: string): boolean { return BRAIN_MAP.get(id)?.provider === 'openai'; }
export function supportsFast(id: string): boolean { return (BRAIN_MAP.get(id) ?? MINIMAX_MAP.get(id))?.fast === true || FAST_MODELS.includes(id); }
export function supportsReasoningEffort(id: string): boolean {
  const spec = BRAIN_MAP.get(id) ?? MINIMAX_MAP.get(id);
  if (spec) return spec.reasoningEffort !== false;
  return !/deepseek-v4-pro/i.test(id);
}
export function cliModelFor(id: string): string {
  return (BRAIN_MAP.get(id) ?? MINIMAX_MAP.get(id))?.cliModel ?? (isClaudeModel(id) ? id : MODELS.opus);
}
/** Maps bare legacy Claude IDs (e.g. claude-opus-5-5 in state.json) to Perplexity equivalents when Anthropic keys are absent. */
export function mapLegacyClaudeToPerplexity(id: string): string {
  if (id === 'claude-opus-5-5') return 'anthropic/claude-opus-5-5';
  if (id === 'claude-sonnet-5-5') return 'anthropic/claude-sonnet-5-5';
  if (id === 'claude-fable-5-2' || id === 'claude-fable-5-1') return 'anthropic/claude-fable-5-2';
  return id;
}

/** A Claude model id such as claude-opus-5-5. */
export function isClaudeModel(id: string): boolean { return /^claude-[a-z0-9-]{1,80}$/.test(id); }
/** Accepts stored settings, including legacy external ids (see LEGACY_EXTERNAL_MODELS) and curated brain models. */
export function validSettings(value: unknown): value is AgentSettings {
  const s = value as AgentSettings | undefined;
  return !!s && (LEGACY_CLAUDE_IDS.has(s.model) || isAyraModel(s.model) || BRAIN_MAP.has(s.model) || MINIMAX_MAP.has(s.model) || isLegacyExternalModel(s.model))
    && EFFORTS.includes(s.effort) && typeof s.fast === 'boolean'
    && (s.family === undefined || (typeof s.family === 'string' && /^[a-z]{1,32}$/.test(s.family)));
}
/** Family of a model id, e.g. claude-fable-5-2 -> fable. */
export function familyOf(id: string): string | undefined {
  const bare = id.startsWith('anthropic/') ? id.slice('anthropic/'.length) : id;
  return /^claude-([a-z]+)-/.exec(bare)?.[1];
}
export function settingsFamily(s: AgentSettings): string { return s.family ?? familyOf(s.model) ?? 'opus'; }
/** Turns legacy external or unknown model ids into the configured fallback model while keeping effort and fast preference. */
export function claudeSettings(s: AgentSettings, fallback: { model: string; family?: string } = { model: 'claude-opus-5-5' }): AgentSettings {
  if (isClaudeModel(s.model) || BRAIN_MAP.has(s.model)) return s;
  const { family: _family, ...rest } = s;
  return { ...rest, model: fallback.model, ...(fallback.family ? { family: fallback.family } : {}) };
}
/** Rollback-safe stored form of a family choice. */
export function familySettings(family: string): { model: string; family?: string } {
  const old = { fable: 'claude-fable-5-1', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' } as const;
  return Object.hasOwn(old, family) ? { model: old[family as keyof typeof old] } : { model: 'claude-opus-5-5', family };
}
/** Models with fast-mode prices in the built-in table; the price book adds any the pricing page lists. */
export const FAST_MODELS = ['claude-fable-5-2', 'claude-opus-5-5'];
export function effectiveSettings(settings: AgentSettings, fastAllowed: (model: string) => boolean = model => supportsFast(model)): AgentSettings {
  return { ...settings, fast: settings.fast && fastAllowed(settings.model) };
}
/** Readable label for a model id; legacy external ids stay verbatim. */
export function modelLabel(model: string): string {
  const spec = BRAIN_MAP.get(model) ?? MINIMAX_MAP.get(model);
  if (spec) return spec.label;
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  return m ? m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '') : model;
}
export function settingsLabel(settings: AgentSettings): string {
  const s = settings;
  return `${modelLabel(s.model)} · ${s.fast ? 'Fast' : 'Standard'} · ${s.effort} effort`;
}
