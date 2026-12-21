import { PAUSE_API_KINDS } from './recovery.js';

/** W48-09: busy or unreachable API; retried automatically with backoff before the queue waits for a healthy key. */
export const TRANSIENT_API_KINDS = ['overloaded', 'server_error', 'network_error', 'rate_limit'];
/** Waits before each automatic retry of a transient failure (then the task waits for a key check). */
export const TRANSIENT_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 5 * 60_000];
/** Failed attempts of one task after which automatic re-runs stop (it stays in /queue with Retry). */
export const MAX_API_ATTEMPTS = 6;
/** At most this many tasks wait for the API at once; older saved tasks expire. */
export const MAX_SAVED_TASKS = 10;
export const SAVED_TASK_MAX_AGE_MS = 24 * 60 * 60_000;

/** Saved on a task that failed on a Claude API problem and waits for an automatic re-run. */
export interface ApiRetry { kind: string; attempts: number; savedAt: string; usedTools?: boolean }
export type ApiPlan = { action: 'retry'; delayMs: number; retry: number; of: number } | { action: 'wait' } | { action: 'give_up' };

export function recoverableApiKind(kind: string): boolean { return PAUSE_API_KINDS.includes(kind) || TRANSIENT_API_KINDS.includes(kind); }

/** The plain reason, for the owner. */
export function apiReason(kind: string): string {
  const reasons: Record<string, string> = {
    billing_error: 'Claude credits ran out (billing error).',
    authentication_failed: 'The Claude API key was rejected (authentication error).',
    credentials_exhausted: 'No Claude API key is working right now (all keys failed).',
    account_restricted: 'The Claude account is restricted (account limit).',
    account_on_hold: 'The Claude account is on hold.',
    verification_required: 'The Claude account needs verification in Anthropic Console.',
    oauth_org_not_allowed: 'The Claude account is not allowed for this organization.',
    rate_limit: 'Claude API rate limit reached.',
    overloaded: 'Claude API is overloaded right now.',
    server_error: 'Claude API had a server error.',
    network_error: 'Claude API could not be reached (network error).',
  };
  return reasons[kind] ?? `Claude API problem (${kind.replace(/_/g, ' ')}).`;
}

/** attempts counts failed attempts of this task, including the one that just failed. */
export function planApiRetry(kind: string, attempts: number): ApiPlan {
  if (attempts >= MAX_API_ATTEMPTS) return { action: 'give_up' };
  if (TRANSIENT_API_KINDS.includes(kind) && attempts <= TRANSIENT_RETRY_DELAYS_MS.length) return { action: 'retry', delayMs: TRANSIENT_RETRY_DELAYS_MS[attempts - 1], retry: attempts, of: TRANSIENT_RETRY_DELAYS_MS.length };
  return { action: 'wait' };
}

const span = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? '' : 's'}`;

/** One clear owner message: the plain reason and what happens next. */
export function apiFailureMessage(kind: string, plan: ApiPlan, options: { attempts: number; scheduled?: boolean; usedTools?: boolean }): string {
  const subject = options.scheduled ? 'this scheduled task' : 'your message';
  const Subject = subject[0].toUpperCase() + subject.slice(1);
  const started = options.usedTools ? ' Some work had already started; the re-run checks what is done and continues without repeating it.' : '';
  if (plan.action === 'give_up') return `${apiReason(kind)} I stopped retrying automatically after ${options.attempts} failed attempts. ${Subject} is kept in /queue; tap Retry there when Claude works again.`;
  if (plan.action === 'retry') return `${apiReason(kind)} ${Subject} is saved; I retry it automatically in about ${span(plan.delayMs)} (retry ${plan.retry} of ${plan.of}).${started} /stop cancels it.`;
  const when = kind === 'billing_error' ? 'when credits are back'
    : TRANSIENT_API_KINDS.includes(kind) ? 'when the Claude API works again' : 'when a Claude key works again';
  const tried = TRANSIENT_API_KINDS.includes(kind) ? ` It still failed after ${TRANSIENT_RETRY_DELAYS_MS.length} retries.` : '';
  const checks = TRANSIENT_API_KINDS.includes(kind) ? 'every few minutes' : 'every 10 minutes';
  return `${apiReason(kind)}${tried} The queue is paused; ${subject} is saved and runs automatically ${when} (checked ${checks}).${started} /stop cancels it.`;
}

/** Finding 3: tools that only read or plan; using them does not change files or outside systems. */
const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'ToolSearch', 'WebSearch', 'WebFetch', 'ExitPlanMode', 'EnterPlanMode']);
/** Finding 3: an 'effect' event names the tool for a real tool call; answer text carries no tool and is not a side effect.
 * Any tool outside the read-only set (commands, edits, MCP tools, helpers) may have changed something. */
export function sideEffectTool(tool: string | undefined): boolean { return !!tool && !READ_ONLY_TOOLS.has(tool); }

/** Finding 3: an API failure after tools ran is never re-run automatically; the owner decides with Retry. */
export function apiToolsUsedMessage(kind: string, options: { scheduled?: boolean } = {}): string {
  const subject = options.scheduled ? 'This scheduled task' : 'Your task';
  return `${apiReason(kind)} ${subject} had already used tools (commands, file edits, messages or other actions may have happened), so it was not re-run automatically, to avoid repeating them. Check what was done, then tap Retry (here or in /queue) when Claude works again.`;
}

/** Prefix for the automatic re-run, so Claude continues instead of repeating finished work. */
export function apiRerunNote(retry: ApiRetry): string {
  return `[Host notice: automatic re-run after a Claude API failure (${retry.kind.replace(/_/g, ' ')}).${retry.usedTools ? ' Some of this work was already done before the failure.' : ''} Check this conversation and the current files for what was already answered or done, continue only the remaining work, and do not repeat completed actions.]\n\n`;
}
