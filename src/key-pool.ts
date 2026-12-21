import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';
import type { StateStore } from './state.js';
import type { UsageLedger } from './usage.js';
import { button, BACK, type Buttons } from './ui.js';

const reason = z.enum(['authentication_failed', 'billing_error', 'rate_limit', 'overloaded', 'server_error', 'network_error', 'account_on_hold', 'verification_required', 'oauth_org_not_allowed', 'model_not_found', 'invalid_request', 'unknown']);
export type KeyReason = z.infer<typeof reason>;
export const keyRecordSchema = z.object({
  label: z.string().max(32), status: z.enum(['ready', 'healthy', 'no_credit', 'rejected', 'cooldown', 'blocked', 'error', 'retired']),
  attempts: z.number().int().nonnegative(), successes: z.number().int().nonnegative(), failures: z.number().int().nonnegative(), checks: z.number().int().nonnegative(),
  lastAttemptAt: z.string().datetime().optional(), lastSuccessAt: z.string().datetime().optional(), lastFailureAt: z.string().datetime().optional(), lastCheckAt: z.string().datetime().optional(),
  nextCheckAt: z.string().datetime(), lastError: reason.optional(),
  authFailureSince: z.string().datetime().optional(), retiredAt: z.string().datetime().optional(),
  history: z.array(z.object({ at: z.string().datetime(), event: z.enum(['added', 'selected', 'working', 'failed', 'recovered', 'retired']), reason: reason.optional(), source: z.enum(['task', 'check', 'setup']) })),
});
export type KeyRecord = z.infer<typeof keyRecordSchema>;
/** model: the configured Claude model (finding 13), so the probe never depends on one hard-coded model id. */
export type CredentialKind = 'api' | 'oauth' | 'openai' | 'perplexity' | 'minimax';
export type KeyProbe = (key: string, signal: AbortSignal, model?: string, kind?: CredentialKind) => Promise<{ ok: boolean; kind?: KeyReason; retryAfterMs?: number }>;
/** Used only when no model is passed (old callers). */
const FALLBACK_PROBE_MODEL = 'claude-sonnet-5-5';
type Credential = { id: string; key: string; label: string; kind: CredentialKind };
const restricted = ['account_on_hold', 'verification_required', 'oauth_org_not_allowed'];
/** B2: a 429 cools only that key: the provider's retry-after, else 60 s, capped at 5 min. */
export const rateLimitCooldownMs = (retryAfterMs?: number) => Math.min(5 * 60_000, Math.max(1000, retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? retryAfterMs : 60_000));
const transient = ['overloaded', 'server_error', 'network_error'];
const stamp = (ms: number) => new Date(ms).toISOString();
const AUTH_RETIRE_MS = 48 * 60 * 60_000;
/** W48-09: credit, auth and account failures are rechecked this often, so a paused queue resumes soon after recovery. */
export const FAILED_KEY_RECHECK_MS = 10 * 60_000;

function migrateAuthStreak(record: KeyRecord) {
  if (record.lastError !== 'authentication_failed' || record.authFailureSince) return;
  // Only observed consecutive failures count. An old success timestamp proves no streak.
  for (const entry of record.history.toReversed()) {
    if (entry.event === 'selected') continue;
    if (entry.event !== 'failed' || entry.reason !== 'authentication_failed') break;
    record.authFailureSince = entry.at;
  }
}
class ProbeAccountingError extends Error {}

/** No raw credentials or provider error descriptions enter durable state. */
export class KeyPool {
  readonly primaryId: string;
  private credentials: Credential[];
  private checking?: Promise<void>;
  private probeAbort?: AbortController;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  /** B1: called after any key works again (task or check), so an API-paused queue can resume. */
  onHealthy?: (source: 'task' | 'check') => void | Promise<void>;
  constructor(private config: Config, private store: StateStore, private probe: KeyProbe = messageProbe(), private now = Date.now) {
    const sources: { key: string; kind: CredentialKind; label?: string }[] = [];
    if (config.brainMode === 'minimax') {
      (config.minimaxKeys ?? []).forEach((key, idx) => sources.push({ key, kind: 'minimax', label: `MiniMax ${idx + 1}` }));
    } else {
      if (config.oauthToken) sources.push({ key: config.oauthToken, kind: 'oauth' });
      else if (config.apiKey) {
        for (const key of [config.apiKey, ...(config.backupKeys ?? [])]) sources.push({ key, kind: 'api' });
      }
      if (config.perplexityApiKey) sources.push({ key: config.perplexityApiKey, kind: 'perplexity', label: 'Perplexity' });
      if (config.openaiApiKey) sources.push({ key: config.openaiApiKey, kind: 'openai', label: 'OpenAI' });
    }
    const unique = [...new Map(sources.map(source => [source.key, source])).values()];
    let anthropicIdx = 0;
    this.credentials = unique.map(source => {
      let label = source.label;
      if (!label) {
        const idx = anthropicIdx++;
        label = config.keyLabels?.[idx] ?? (source.kind === 'oauth' ? 'Claude OAuth' : `Key ${idx + 1}`);
      }
      return { ...source, id: createHash('sha256').update(source.key).digest('hex').slice(0, 16), label };
    });
    this.primaryId = this.credentials[0].id;
    store.data.keyRecords ??= Object.create(null); store.data.disabledKeyIds ??= [];
    for (const c of this.credentials) {
      const previous = store.data.keyRecords![c.id];
      if (previous) { previous.label = c.label; migrateAuthStreak(previous); continue; }
      store.data.keyRecords![c.id] = { label: c.label, status: store.data.disabledKeyIds.includes(c.id) ? 'error' : 'ready', attempts: 0, successes: 0, failures: 0, checks: 0, nextCheckAt: stamp(this.now()), history: [{ at: stamp(this.now()), event: 'added', source: 'setup' }] };
    }
    // A retired key that is no longer configured is dead: drop its record, keep one history line.
    const configured = new Set(this.credentials.map(c => c.id));
    for (const [id, r] of Object.entries(store.data.keyRecords!)) if (!configured.has(id) && r.status === 'retired') this.forget(id, 'retired and no longer configured');
    this.credentials = this.credentials.filter(c => store.data.keyRecords![c.id].status !== 'retired');
    if (store.data.activeKeyId && store.data.keyRecords![store.data.activeKeyId]?.status === 'retired') delete store.data.activeKeyId;
  }
  private configuredIds() {
    const keys = this.config.brainMode === 'minimax'
      ? (this.config.minimaxKeys ?? []).filter(Boolean)
      : [this.config.apiKey, ...(this.config.backupKeys ?? []), this.config.oauthToken ?? '', this.config.perplexityApiKey ?? '', this.config.openaiApiKey ?? ''].filter(Boolean);
    return new Set(keys.map(key => createHash('sha256').update(key).digest('hex').slice(0, 16)));
  }
  private forget(id: string, reason: string) {
    const d = this.store.data; const record = d.keyRecords![id]; if (!record) return;
    delete d.keyRecords![id];
    d.removedKeys = [...(d.removedKeys ?? []), { label: record.label, removedAt: stamp(this.now()), reason }].slice(-50);
    d.disabledKeyIds = d.disabledKeyIds?.filter(x => x !== id);
    if (d.activeKeyId === id) delete d.activeKeyId;
  }
  /** The owner's Remove button: only retired keys or keys no longer in the environment. */
  async remove(id: string): Promise<void> {
    const record = this.store.data.keyRecords![id];
    if (!record || (record.status !== 'retired' && this.configuredIds().has(id))) throw new Error('Only retired or unconfigured keys can be removed. A configured key with no credit comes back after a recharge.');
    this.forget(id, 'removed by the owner'); this.credentials = this.credentials.filter(c => c.id !== id); await this.store.save();
  }
  /** Records of keys that left the environment without being retired (e.g. out of credit). */
  private unconfigured() { const configured = this.configuredIds(); return Object.entries(this.store.data.keyRecords!).filter(([id, r]) => !configured.has(id) && r.status !== 'retired').map(([id, r]) => ({ ...r, id, selected: false })); }
  async initialize() { await this.store.save(); }
  list() { return this.credentials.map(c => ({ ...this.record(c.id), id: c.id, selected: this.store.data.activeKeyId === c.id })); }
  private archived() { return Object.entries(this.store.data.keyRecords!).filter(([, r]) => r.status === 'retired').map(([id, r]) => ({ ...r, id, selected: false })); }
  private record(id: string): KeyRecord {
    const record = this.store.data.keyRecords![id];
    if (!record || (!this.credentials.some(c => c.id === id) && record.status !== 'retired')) throw new Error('Unknown configured key.');
    return record;
  }
  /** Usable credentials, preferred first. includeCooling also returns keys in a short busy-API cooldown (M2). */
  available(includeCooling = false) {
    if (!this.credentials.length) return [];
    const preferred = this.credentials.some(c => c.id === this.store.data.activeKeyId) ? this.store.data.activeKeyId! : this.credentials[0].id;
    const current = this.record(preferred);
    if (current.lastError && restricted.includes(current.lastError)) throw new Error(current.lastError);
    return this.credentials.filter(c => !this.store.data.disabledKeyIds!.includes(c.id)
      && !['blocked', 'rejected', 'no_credit'].includes(this.record(c.id).status)
      && !(this.record(c.id).lastError && restricted.includes(this.record(c.id).lastError!))
      && !(!includeCooling && this.record(c.id).status === 'cooldown' && Date.parse(this.record(c.id).nextCheckAt) > this.now()))
      .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
  }
  selectedConfig(): Config | undefined {
    try { const credential = this.available()[0]; return credential ? this.configFor(credential) : undefined; }
    catch { return undefined; }
  }
  configFor(credential: Credential): Config {
    if (credential.kind === 'minimax') {
      const others = (this.config.minimaxKeys ?? []).filter(k => k !== credential.key);
      return { ...this.config, minimaxKeys: [credential.key, ...others] };
    }
    if (credential.kind === 'openai' || credential.kind === 'perplexity') return { ...this.config };
    return { ...this.config, apiKey: credential.kind === 'api' ? credential.key : '', oauthToken: credential.kind === 'oauth' ? credential.key : undefined };
  }
  async begin(id: string) {
    this.probeAbort?.abort();
    const r = this.record(id); if (r.status === 'retired') throw new Error('This key has been retired.');
    r.attempts++; r.lastAttemptAt = stamp(this.now());
    if (this.store.data.activeKeyId !== id) r.history.push({ at: r.lastAttemptAt, event: 'selected', source: 'task' });
    this.store.data.activeKeyId = id; await this.store.save();
  }
  async success(id: string, source: 'task' | 'check' = 'task') {
    const r = this.record(id), at = stamp(this.now());
    if (r.status === 'retired') return;
    if (r.status !== 'healthy') r.history.push({ at, event: r.failures ? 'recovered' : 'working', source });
    r.status = 'healthy'; r.lastSuccessAt = at; delete r.lastError; delete r.authFailureSince;
    if (source === 'task') r.successes++;
    this.store.data.disabledKeyIds = this.store.data.disabledKeyIds!.filter(x => x !== id);
    r.nextCheckAt = stamp(this.now() + 6 * 60 * 60_000); await this.store.save();
    try { await this.onHealthy?.(source); } catch { console.warn('Queue auto-resume after key recovery failed.'); }
  }
  async failure(id: string, kind: string, source: 'task' | 'check' = 'task', retryAfterMs?: number) {
    const r = this.record(id), safe = reason.safeParse(kind).success ? kind as KeyReason : 'unknown';
    if (r.status === 'retired') return;
    r.failures++; r.lastError = safe; r.lastFailureAt = stamp(this.now());
    r.status = safe === 'billing_error' ? 'no_credit' : safe === 'authentication_failed' ? 'rejected' : restricted.includes(safe) ? 'blocked' : transient.includes(safe) || safe === 'rate_limit' ? 'cooldown' : 'error';
    r.nextCheckAt = stamp(this.now() + (safe === 'rate_limit' ? rateLimitCooldownMs(retryAfterMs) : (transient.includes(safe) ? 2 * 60_000 : FAILED_KEY_RECHECK_MS)));
    r.history.push({ at: r.lastFailureAt, event: 'failed', reason: safe, source });
    if (safe === 'authentication_failed') {
      r.authFailureSince ??= r.lastFailureAt;
      // Retirement requires this fresh verified failure, not just elapsed wall-clock time.
      if (this.now() - Date.parse(r.authFailureSince) >= AUTH_RETIRE_MS) {
        r.status = 'retired'; r.retiredAt = r.lastFailureAt;
        r.history.push({ at: r.retiredAt, event: 'retired', reason: safe, source });
        this.credentials = this.credentials.filter(c => c.id !== id);
        if (this.store.data.activeKeyId === id) delete this.store.data.activeKeyId;
      }
    } else delete r.authFailureSince;
    if (['billing_error', 'authentication_failed'].includes(safe) && !this.store.data.disabledKeyIds!.includes(id)) this.store.data.disabledKeyIds!.push(id);
    await this.store.save();
  }
  checkDue(): Promise<void> {
    if (this.checking) return this.checking;
    this.checking = this.checkLoop().finally(() => { this.checking = undefined; });
    return this.checking;
  }
  /** W48-09: while the queue waits for the API, every key is checked again within withinMs (never later than already planned). */
  async recheckSoon(withinMs = FAILED_KEY_RECHECK_MS) {
    const due = this.now() + withinMs;
    for (const { id } of this.credentials) { const r = this.record(id); if (Date.parse(r.nextCheckAt) > due) r.nextCheckAt = stamp(due); }
    await this.store.save();
  }
  async requestChecks() {
    // The old /health retry command now verifies recovery instead of blindly enabling keys.
    for (const { id } of this.credentials) {
      const r = this.record(id);
      // B2: rate-limited keys are rechecked too; only a check in the last minute is skipped.
      if (r.lastCheckAt && this.now() - Date.parse(r.lastCheckAt) < 60_000) continue;
      r.nextCheckAt = stamp(this.now());
    }
    await this.store.save();
    void this.checkDue().catch(() => console.warn('Key status check deferred; storage unavailable.'));
  }
  private async checkLoop() {
    for (const c of [...this.credentials]) {
      if (this.stopped || this.store.data.active) return;
      const r = this.record(c.id); if (r.status === 'retired' || Date.parse(r.nextCheckAt) > this.now()) continue;
      // Claude Code OAuth cannot be validated through the public Messages API.
      // Its validity is therefore verified by the next real SDK task, rather
      // than sending the token to an incompatible endpoint.
      if (c.kind === 'oauth') { r.lastCheckAt = stamp(this.now()); r.nextCheckAt = stamp(this.now() + 6 * 60 * 60_000); await this.store.save(); continue; }
      const lastAttempt = r.lastAttemptAt;
      let timedOut = false;
      const abort = this.probeAbort = new AbortController(); const timer = setTimeout(() => { timedOut = true; abort.abort(); }, 15_000);
      let result: Awaited<ReturnType<KeyProbe>>;
      try { result = await this.probe(c.key, abort.signal, this.config.model, c.kind); }
      catch (error) { if (error instanceof ProbeAccountingError) throw error; if (abort.signal.aborted && !timedOut) continue; result = { ok: false, kind: 'network_error' }; }
      finally { clearTimeout(timer); if (this.probeAbort === abort) this.probeAbort = undefined; }
      if (this.stopped || this.record(c.id).status === 'retired' || (abort.signal.aborted && !timedOut) || r.lastAttemptAt !== lastAttempt) continue;
      r.checks++; r.lastCheckAt = stamp(this.now());
      if (result.ok) await this.success(c.id, 'check'); else await this.failure(c.id, result.kind ?? 'unknown', 'check', result.retryAfterMs);
      console.log(`API key check: ${r.label}; status=${r.status}; checks=${r.checks}; activeKeys=${this.credentials.length}; retiredKeys=${this.archived().length}.`);
    }
  }
  start() { if (this.timer) return; const tick = () => void this.checkDue().catch(() => console.warn('Key status check deferred; storage unavailable.')); this.timer = setInterval(tick, 60_000); this.timer.unref(); tick(); }
  async stop() { this.stopped = true; clearInterval(this.timer); this.probeAbort?.abort(); await this.checking; }
  panel(id?: string, page = 0): { text: string; buttons: Buttons } {
    const retired = [...this.archived(), ...this.unconfigured()], rows = id === 'retired' ? retired : this.list();
    const r = [...rows, ...retired].find(x => x.id === id);
    const time = (v?: string) => v ? new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }) + ' IST' : 'not yet';
    if (!r) return { text: `${id === 'retired' ? 'Retired keys' : 'API key status'} · ${rows.length} keys\n\n` + rows.map(x => `${x.selected ? '▶ ' : ''}${x.label}: ${x.status}${x.lastError ? ' (' + x.lastError + ')' : ''}\nTask successes: ${x.successes} · Failures: ${x.failures}\nLast success: ${time(x.lastSuccessAt)}`).join('\n\n') + '\n\nAuto checks: healthy keys every 6h; credit/auth/account failures every 10m; network/server failures every 2m; a rate-limited key rests for its retry-after (max 5m) while other keys work. Checks wait while a task runs. After 48h of consecutive authentication failures, a fresh failed check permanently removes the key from routing and checks. History is kept. Status is historical, not a credit balance.', buttons: [...rows.map(x => [button(x.label + ' · history', `keyhistory ${x.id} 0`), ...(id === 'retired' ? [button('Remove ' + x.label, `keyremove ${x.id}`)] : [])]), ...(id !== 'retired' && retired.length ? [[button(`Retired keys (${retired.length})`, 'keys retired')]] : []), [button(id === 'retired' ? 'Active keys' : 'Refresh', 'keys')], ...BACK] };
    const pages = Math.max(1, Math.ceil(r.history.length / 8)), p = Math.max(0, Math.min(pages - 1, page));
    const history = r.history.toReversed().slice(p * 8, (p + 1) * 8);
    return { text: `${r.label} · ${r.status}${r.selected ? ' · selected' : ''}\nAttempts: ${r.attempts} · Completed: ${r.successes} · Failures: ${r.failures} · Checks: ${r.checks}\nLast success: ${time(r.lastSuccessAt)}\nLast failure: ${time(r.lastFailureAt)}\nLast check: ${time(r.lastCheckAt)}\n${r.retiredAt ? 'Retired: ' + time(r.retiredAt) : 'Next check: ' + time(r.nextCheckAt)}${r.authFailureSince ? '\nAuthentication failures since: ' + time(r.authFailureSince) : ''}\n\nHistory ${p + 1}/${pages}\n` + history.map(h => `${time(h.at)}\n${h.event}${h.reason ? ': ' + h.reason : ''} · ${h.source}`).join('\n\n'), buttons: [...(p > 0 ? [[button('Newer', `keyhistory ${id} ${p - 1}`)]] : []), ...(p + 1 < pages ? [[button('Older', `keyhistory ${id} ${p + 1}`)]] : []), [button('All keys', 'keys')], ...BACK] };
  }
}

/** One output token on the configured model, fixed endpoint, no user content or raw error logging. */
export function messageProbe(ledger?: UsageLedger, fetcher: typeof fetch = fetch): KeyProbe {
  return async (key, signal, model = FALLBACK_PROBE_MODEL, credKind = 'api') => {
    if (credKind === 'openai') {
      const response = await fetcher('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6-luna', input: 'OK', max_output_tokens: 16 }),
        signal,
        redirect: 'error',
      });
      if (response.ok) return { ok: true };
      const body = await response.json().catch(() => ({})) as { error?: { code?: string; type?: string; message?: string } };
      const detail = body.error?.message ?? '';
      const errKind: KeyReason = response.status === 401 ? 'authentication_failed'
        : response.status === 402 || /insufficient_quota|credit|billing/i.test(detail) ? 'billing_error'
        : response.status === 429 ? 'rate_limit' : response.status >= 500 ? 'server_error' : 'unknown';
      return { ok: false, kind: errKind };
    }
    if (credKind === 'minimax') {
      const response = await fetcher('https://api.minimax.io/anthropic/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'MiniMax-M3.1-Flash', messages: [{ role: 'user', content: 'OK' }], max_tokens: 16 }),
        signal,
        redirect: 'error',
      });
      if (response.ok) return { ok: true };
      const body = await response.json().catch(() => ({})) as { error?: { type?: string; message?: string } };
      const detail = body.error?.message ?? '';
      const errKind: KeyReason = response.status === 401 ? 'authentication_failed'
        : response.status === 402 || /insufficient|balance|credit|billing/i.test(detail) ? 'billing_error'
        : response.status === 429 ? 'rate_limit' : response.status >= 500 ? 'server_error' : 'unknown';
      return { ok: false, kind: errKind };
    }
    if (credKind === 'perplexity') {
      const response = await fetcher('https://api.perplexity.ai/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'anthropic/claude-haiku-5-5', input: 'OK', max_output_tokens: 16 }),
        signal,
        redirect: 'error',
      });
      if (response.ok) return { ok: true };
      const body = await response.json().catch(() => ({})) as { error?: { type?: string; message?: string } };
      const detail = body.error?.message ?? '';
      const errKind: KeyReason = response.status === 401 ? 'authentication_failed'
        : response.status === 402 || /credit|billing/i.test(detail) ? 'billing_error'
        : response.status === 429 ? 'rate_limit' : response.status >= 500 ? 'server_error' : 'unknown';
      return { ok: false, kind: errKind };
    }
    const response = await fetcher('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'Reply OK.' }] }), signal, redirect: 'error' });
    const body = await response.json().catch(() => ({})) as { id?: string; model?: string; usage?: Record<string, unknown>; error?: { type?: string; message?: string } };
    if (response.ok && body.id && body.model && body.usage) {
      if (ledger) { try { await ledger.recordProbe(body.id, body.model, body.usage); } catch { throw new ProbeAccountingError('Probe usage storage failed.'); } }
      return { ok: true };
    }
    const detail = body.error?.message ?? '', type = body.error?.type;
    // Finding 13: an unknown/retired model id is a model problem, not a key problem: the key authenticated, so it is OK.
    if (response.status === 404 && (type === 'not_found_error' || /model/i.test(detail))) return { ok: true };
    const kind: KeyReason = response.status === 401 ? 'authentication_failed'
      : /account.*hold|suspend/i.test(detail) ? 'account_on_hold'
      : /verif/i.test(detail) && response.status === 403 ? 'verification_required'
      : response.status === 402 || /credit balance|insufficient credit|credit.*too low/i.test(detail) ? 'billing_error'
      : response.status === 429 ? 'rate_limit' : response.status === 529 ? 'overloaded'
      : response.status >= 500 ? 'server_error' : response.status === 403 ? 'oauth_org_not_allowed'
      : response.status === 404 ? 'model_not_found' : type === 'invalid_request_error' ? 'invalid_request' : 'unknown';
    const retryAfter = Number(response.headers?.get?.('retry-after'));
    return { ok: false, kind, ...(kind === 'rate_limit' && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}) };
  };
}
