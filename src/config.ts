import path from 'node:path';
import { DEFAULT_BRAIN_MODEL, DEFAULT_MINIMAX_MODEL, EFFORTS, MODELS, familyOf, familySettings, isBrainModel, isMiniMaxBrainModel, mapLegacyClaudeToPerplexity, type Effort } from './settings.js';
import type { ResponsesBridge } from './bridge.js';
import type { MiniMaxBridge } from './minimax-bridge.js';

export interface Config {
  ayra?: boolean;
  token: string; owner: number; apiKey: string; dataDir: string;
  /** Claude Code OAuth is intentionally separate from API-key credentials. */
  oauthToken?: string;
  /** 'main' = OpenAI/OpenRouter/Anthropic; 'minimax' = Second Brain (disconnects main brain without deleting env keys). */
  brainMode?: 'main' | 'minimax';
  openaiApiKey?: string;
  perplexityApiKey?: string;
  minimaxKeys?: string[];
  bridge?: ResponsesBridge;
  minimaxBridge?: MiniMaxBridge;
  upgradeGithubToken?: string; upgradeRenderToken?: string; upgradeRenderServiceId?: string;
  model: string; effort: Effort; fast: boolean; permissionMode: 'auto';
  /** D3: answer mid-task owner messages with a quick tool-less reply (LIVE_STEER, default true). */
  liveSteer?: boolean;
  maxTurns: number; timeoutMs: number;
  /** Model families offered in /model (ALLOWED_MODEL_FAMILIES); the newest model of each comes from the Models API. */
  modelFamilies: string[];
  /** Set only when CLAUDE_MODEL names a family without an old id (see familySettings). */
  modelFamily?: string;
  /** RENDER_API_KEY and GITHUB_TOKEN when set: only redacted here, used by /update. */
  updateKeys?: string[];
  backupKeys?: string[]; backupEncryptionKey?: string;
  keyLabels?: string[]; elevenLabsKey?: string;
  /** W48-01: ELEVENLABS_API_KEY then ELEVENLABS_API_KEYS (comma-separated), tried in order. */
  elevenLabsKeys?: string[];
  /** GOOGLE_TOOLS=false hides the Gmail/Drive/Calendar tools (default on; they stay inert until the owner sets them up). */
  googleTools?: boolean;
  /** WHATSAPP_TOOLS=false hides the WhatsApp Bridge tools (default on; inert until the owner links WhatsApp). */
  whatsappTools?: boolean;
}

export function configSecrets(c: Config): string[] {
  return [
    c.token, c.apiKey,
    ...(c.oauthToken ? [c.oauthToken] : []),
    ...(c.openaiApiKey ? [c.openaiApiKey] : []),
    ...(c.perplexityApiKey ? [c.perplexityApiKey] : []),
    ...(c.minimaxKeys ?? []),
    ...(c.upgradeGithubToken ? [c.upgradeGithubToken] : []),
    ...(c.upgradeRenderToken ? [c.upgradeRenderToken] : []),
    ...(c.backupKeys ?? []),
    ...(c.backupEncryptionKey ? [c.backupEncryptionKey] : []),
    ...(c.elevenLabsKey ? [c.elevenLabsKey] : []),
    ...(c.elevenLabsKeys ?? []),
    ...(c.updateKeys ?? []),
  ].filter(Boolean);
}

export function loadAyraConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const key = env.AYRA_USE_SHARED_PERPLEXITY === 'true'
    ? env.PERPLEXITY_API_KEY?.trim() : env.AYRA_PERPLEXITY_API_KEY?.trim();
  if (!key || /^(replace|your_|<)/i.test(key)) throw new Error(`Set ${env.AYRA_USE_SHARED_PERPLEXITY === 'true' ? 'PERPLEXITY_API_KEY' : 'AYRA_PERPLEXITY_API_KEY'} in the private environment.`);
  // Only pass explicitly supported settings to the shared validator, never a stripped environment.
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: env.AYRA_TELEGRAM_BOT_TOKEN,
      TELEGRAM_OWNER_ID: env.AYRA_TELEGRAM_OWNER_ID,
      PERPLEXITY_API_KEY: key,
      DATA_DIR: env.AYRA_DATA_DIR?.trim() || './ayra-data',
      BACKUP_ENCRYPTION_KEY: env.AYRA_BACKUP_ENCRYPTION_KEY,
      ELEVENLABS_API_KEY: env.AYRA_ELEVENLABS_API_KEY,
      ELEVENLABS_API_KEYS: env.AYRA_ELEVENLABS_API_KEYS,
      GOOGLE_TOOLS: env.AYRA_GOOGLE_TOOLS,
      WHATSAPP_TOOLS: env.AYRA_WHATSAPP_TOOLS,
      MAX_TURNS: env.AYRA_MAX_TURNS,
      JOB_TIMEOUT_MINUTES: env.AYRA_JOB_TIMEOUT_MINUTES,
      CLAUDE_EFFORT: env.AYRA_EFFORT,
      CLAUDE_FAST_MODE: 'false', LIVE_STEER: 'false',
    });
    return { ...config, ayra: true, modelFamilies: [] };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new Error(error.message.replace(/\b(?:CLAUDE_)?([A-Z][A-Z_]+)\b/g, 'AYRA_$1'));
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value || /^(replace|your_|<)/i.test(value)) throw new Error(`Set ${key} in the private environment.`);
    return value;
  };
  const positive = (key: string, fallback: number) => {
    const n = Number(env[key] ?? fallback);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} must be positive.`);
    return n;
  };
  const token = required('TELEGRAM_BOT_TOKEN');
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('Invalid TELEGRAM_BOT_TOKEN format.');
  const ownerText = required('TELEGRAM_OWNER_ID');
  const owner = Number(ownerText);
  if (!/^\d+$/.test(ownerText) || !Number.isSafeInteger(owner) || owner <= 0) throw new Error('Invalid TELEGRAM_OWNER_ID.');
  if ((env.CLAUDE_PERMISSION_MODE ?? 'auto') !== 'auto') throw new Error('CLAUDE_PERMISSION_MODE must be auto; bypass is not enabled.');
  const effort = (env.CLAUDE_EFFORT ?? 'high') as Effort;
  if (!EFFORTS.includes(effort)) throw new Error('CLAUDE_EFFORT must be low, medium, high, xhigh or max.');
  if (!['true', 'false'].includes(env.CLAUDE_FAST_MODE ?? 'true')) throw new Error('CLAUDE_FAST_MODE must be true or false.');
  if (!['true', 'false'].includes(env.LIVE_STEER ?? 'true')) throw new Error('LIVE_STEER must be true or false.');
  if (!['true', 'false'].includes(env.GOOGLE_TOOLS ?? 'true')) throw new Error('GOOGLE_TOOLS must be true or false.');
  if (!['true', 'false'].includes(env.WHATSAPP_TOOLS ?? 'true')) throw new Error('WHATSAPP_TOOLS must be true or false.');
  const families = (env.ALLOWED_MODEL_FAMILIES ?? 'fable,opus,sonnet').split(',').map(f => f.trim());
  if (!families.length || families.length > 8 || families.some(f => !/^[a-z]{1,32}$/.test(f))) throw new Error('ALLOWED_MODEL_FAMILIES must be a comma-separated list of model families, e.g. fable,opus,sonnet.');
  const modelFamilies = [...new Set(families)];

  const brainModeRaw = (env.BRAIN_MODE?.trim().toLowerCase() || 'main');
  if (brainModeRaw !== 'main' && brainModeRaw !== 'minimax') throw new Error('BRAIN_MODE must be main or minimax.');
  const brainMode = brainModeRaw as 'main' | 'minimax';
  const minimaxKeys = [...new Set([env.MINIMAX_API_KEY ?? '', ...(env.MINIMAX_API_KEYS ?? '').split(',')].map(k => k.trim()).filter(Boolean))];

  const rawApiKey = env.ANTHROPIC_API_KEY?.trim() || '';
  const rawOauthToken = env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || '';
  const rawOpenaiApiKey = env.OPENAI_API_KEY?.trim() || '';
  const rawPerplexityApiKey = env.PERPLEXITY_API_KEY?.trim() || '';

  // When Second Brain (minimax) is active, main brain credentials are cleanly disconnected (without deleting env vars).
  const apiKey = brainMode === 'minimax' ? '' : rawApiKey;
  const oauthToken = brainMode === 'minimax' ? '' : rawOauthToken;
  const openaiApiKey = brainMode === 'minimax' ? '' : rawOpenaiApiKey;
  const perplexityApiKey = brainMode === 'minimax' ? '' : rawPerplexityApiKey;

  if (apiKey && oauthToken) throw new Error('Set exactly one of ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in the private environment.');
  if (brainMode === 'minimax' && !minimaxKeys.length) {
    throw new Error('Set MINIMAX_API_KEY / MINIMAX_API_KEYS in the private environment when BRAIN_MODE=minimax.');
  }
  if (brainMode === 'main' && !apiKey && !oauthToken && !openaiApiKey && !perplexityApiKey) {
    throw new Error('Set OPENAI_API_KEY / PERPLEXITY_API_KEY (or ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN) in the private environment.');
  }

  const defaultRequested = brainMode === 'minimax'
    ? DEFAULT_MINIMAX_MODEL
    : !apiKey && !oauthToken
      ? (perplexityApiKey ? DEFAULT_BRAIN_MODEL : 'gpt-6.2-sol')
      : MODELS.opus;
  const requestedRaw = brainMode === 'minimax'
    ? (env.MINIMAX_MODEL?.trim() || (isMiniMaxBrainModel(env.CLAUDE_MODEL?.trim() || '') ? env.CLAUDE_MODEL!.trim() : DEFAULT_MINIMAX_MODEL))
    : (env.CLAUDE_MODEL?.trim() || defaultRequested);
  const requested = brainMode === 'main' && !apiKey && !oauthToken ? mapLegacyClaudeToPerplexity(requestedRaw) : requestedRaw;
  let model: string;
  let modelFamily: string | undefined;
  if (brainMode === 'minimax' && isMiniMaxBrainModel(requested)) {
    model = requested;
  } else if (isBrainModel(requested)) {
    model = requested;
  } else {
    const requestedFamily = /^[a-z]{1,32}$/.test(requested) ? requested : /^claude-[a-z0-9-]{1,80}$/.test(requested) ? familyOf(requested) : undefined;
    if (!requestedFamily || !modelFamilies.includes(requestedFamily)) throw new Error('CLAUDE_MODEL must be a supported model id or family from ALLOWED_MODEL_FAMILIES.');
    ({ model, family: modelFamily } = familySettings(requestedFamily));
  }

  const maxTurns = positive('MAX_TURNS', 50);
  if (!Number.isInteger(maxTurns)) throw new Error('MAX_TURNS must be an integer.');
  let backupKeys: string[] = [];
  try { backupKeys = JSON.parse(env.ANTHROPIC_BACKUP_KEYS ?? '[]'); if (!Array.isArray(backupKeys) || backupKeys.length > 5 || backupKeys.some(k => typeof k !== 'string' || !k.startsWith('sk-ant-'))) throw new Error(); }
  catch { throw new Error('Set ANTHROPIC_BACKUP_KEYS to a private JSON array of up to five API keys.'); }
  if (oauthToken && backupKeys.length) throw new Error('OAuth credentials cannot be mixed with ANTHROPIC_BACKUP_KEYS.');
  const backupEncryptionKey = env.BACKUP_ENCRYPTION_KEY;
  let keyLabels: string[] | undefined;
  if (env.ANTHROPIC_KEY_LABELS && (apiKey || oauthToken)) {
    try { keyLabels = JSON.parse(env.ANTHROPIC_KEY_LABELS); if (!Array.isArray(keyLabels) || keyLabels.length !== new Set([apiKey || oauthToken, ...backupKeys]).size || keyLabels.some(x => typeof x !== 'string' || !/^[A-Za-z0-9 _-]{1,32}$/.test(x)) || new Set(keyLabels).size !== keyLabels.length) throw new Error(); }
    catch { throw new Error('Set ANTHROPIC_KEY_LABELS to unique non-secret labels for each unique configured key.'); }
  }
  if (backupEncryptionKey && !/^[a-f0-9]{64}$/i.test(backupEncryptionKey)) throw new Error('Set BACKUP_ENCRYPTION_KEY to 32 random bytes encoded as hex.');
  const elevenLabsKeys = [...new Set([env.ELEVENLABS_API_KEY ?? '', ...(env.ELEVENLABS_API_KEYS ?? '').split(',')].map(k => k.trim()).filter(Boolean))];
  return {
    token, owner, apiKey,
    ...(brainMode !== 'main' ? { brainMode } : {}),
    ...(oauthToken ? { oauthToken } : {}),
    ...(openaiApiKey ? { openaiApiKey } : {}),
    ...(perplexityApiKey ? { perplexityApiKey } : {}),
    ...(minimaxKeys.length ? { minimaxKeys } : {}),
    upgradeGithubToken: env.BOT_UPGRADE_GITHUB_TOKEN?.trim() || undefined,
    upgradeRenderToken: env.BOT_UPGRADE_RENDER_API_KEY?.trim() || undefined,
    upgradeRenderServiceId: env.BOT_UPGRADE_RENDER_SERVICE_ID?.trim() || undefined,
    model, backupKeys, backupEncryptionKey, keyLabels,
    elevenLabsKey: elevenLabsKeys[0], elevenLabsKeys,
    effort,
    fast: (env.CLAUDE_FAST_MODE ?? 'true') === 'true',
    liveSteer: (env.LIVE_STEER ?? 'true') === 'true',
    permissionMode: 'auto', maxTurns, modelFamilies,
    ...(modelFamily ? { modelFamily } : {}),
    updateKeys: [env.RENDER_API_KEY, env.GITHUB_TOKEN].map(v => v?.trim()).filter((v): v is string => !!v),
    // B4: idle budget per task; clamped so setTimeout cannot overflow.
    timeoutMs: Math.min(positive('JOB_TIMEOUT_MINUTES', 20), 240) * 60_000,
    googleTools: (env.GOOGLE_TOOLS ?? 'true') === 'true',
    whatsappTools: (env.WHATSAPP_TOOLS ?? 'true') === 'true',
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
  };
}
