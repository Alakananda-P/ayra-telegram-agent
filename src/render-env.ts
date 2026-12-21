/** R2-3: Render environment changes for the bot's own service. render_env_change only STAGES a change and shows
 * the owner an Approve panel; the host applies it through the Render API only after the owner's tap on that exact
 * panel. Values are never shown in full (panel), returned (tool results) or logged. render_env_list returns names only. */
import { randomBytes } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { SessionAccessError, type toolResult as sharedToolResult } from './sessions.js';
import { button, type Buttons } from './ui.js';

export interface EnvChange { key: string; action: 'set' | 'delete'; value?: string }
export class RenderEnvError extends Error {}
export type RenderHttp = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Keys the bot needs to start; the panel warns before they change. */
const STARTUP_KEYS = new Set(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BACKUP_KEYS', 'ANTHROPIC_KEY_LABELS', 'CLAUDE_PERMISSION_MODE', 'CLAUDE_MODEL', 'ALLOWED_MODEL_FAMILIES', 'DATA_DIR', 'BACKUP_ENCRYPTION_KEY']);
export const RENDER_ENV_TTL_MS = 30 * 60_000;
/** Host-only callback data: the 16-hex token is never returned to the model. */
export const RENDER_ENV_CALLBACK = /^renv(apply|deploy|no) ([a-f0-9]{16})$/;
export const RENDER_ENV_TOOL_NAMES = ['render_env_list', 'render_env_change'];

/** Length plus, for values longer than 8 characters, the first 4 characters. Never the full value. */
export function maskValue(value: string): string {
  const chars = [...value];
  if (!chars.length) return '(empty)';
  return chars.length > 8 ? `"${chars.slice(0, 4).join('')}…" (${chars.length} chars)` : `(${chars.length} chars, hidden)`;
}

/** Fix 8: settings that are not secrets but decide who controls the bot or how it runs; the owner must see their full value. */
export const PLAIN_KEYS = new Set(['TELEGRAM_OWNER_ID', 'CLAUDE_PERMISSION_MODE', 'CLAUDE_MODEL', 'ALLOWED_MODEL_FAMILIES', 'DATA_DIR', 'GITHUB_REPOSITORY', 'BACKUP_REPOSITORY', 'AUTO_DEPLOY_TRIGGER', 'MAX_TURNS']);
/** The panel text for one value: plain keys in full (when short and printable), everything else masked. */
export function panelValue(key: string, value: string): string {
  return PLAIN_KEYS.has(key) && value.length <= 200 && !/[\p{Cc}]/u.test(value) ? JSON.stringify(value) : maskValue(value);
}

export class RenderEnvClient {
  constructor(private token: string, private serviceId: string, private http: RenderHttp = fetch as unknown as RenderHttp, private timeoutMs = 30_000) {}
  private async call(path: string, method = 'GET', body?: unknown, allow: number[] = []): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try { response = await this.http(`https://api.render.com/v1/services/${encodeURIComponent(this.serviceId)}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) }); }
    catch { throw new RenderEnvError('Render could not be reached.'); }
    // Never echo Render's response body: it can contain values.
    if (!response.ok && !allow.includes(response.status)) throw new RenderEnvError(`Render returned HTTP ${response.status}.`);
    return { status: response.status, data: await response.json().catch(() => undefined) };
  }
  /** Variable names only (values are dropped as soon as the page is read). */
  async names(): Promise<string[]> {
    const names = new Set<string>(); let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const { data } = await this.call('/env-vars?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      const rows = Array.isArray(data) ? data as { cursor?: unknown; envVar?: { key?: unknown }; key?: unknown }[] : [];
      for (const row of rows) { const key = row?.envVar?.key ?? row?.key; if (typeof key === 'string' && KEY.test(key)) names.add(key); }
      const next = rows.at(-1)?.cursor;
      if (rows.length < 100 || typeof next !== 'string' || !next) break;
      cursor = next;
    }
    return [...names].sort();
  }
  async set(key: string, value: string): Promise<void> { await this.call('/env-vars/' + encodeURIComponent(key), 'PUT', { value }); }
  async remove(key: string): Promise<'deleted' | 'absent'> { return (await this.call('/env-vars/' + encodeURIComponent(key), 'DELETE', undefined, [404])).status === 404 ? 'absent' : 'deleted'; }
  /** Redeploys the commit that is live now (never a newer, unreviewed main). */
  async redeployLive(): Promise<{ id: string; commit: string }> {
    const { data } = await this.call('/deploys?limit=20');
    const live = (Array.isArray(data) ? data : []).map(d => ((d as { deploy?: unknown })?.deploy ?? d) as { status?: unknown; commit?: { id?: unknown } }).find(d => d?.status === 'live');
    const commit = live?.commit?.id;
    if (typeof commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(commit)) throw new RenderEnvError('Render shows no live deploy to redeploy');
    const id = ((await this.call('/deploys', 'POST', { clearCache: 'do_not_clear', commitId: commit })).data as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string') throw new RenderEnvError('Render did not return the new deploy');
    return { id, commit };
  }
}

export interface RenderEnvHost {
  /** Sends the approval panel; returns the tracked panel message id (undefined when it cannot be tracked). */
  panel(text: string, buttons: Buttons, scope: string, ttlMs: number): Promise<number | undefined>;
  dismiss(scope: string): Promise<void>;
  say(text: string): Promise<void>;
}
interface Pending { token: string; changes: EnvChange[]; reason: string; expires: number; scope: string; panelId?: number }

export class RenderEnvApprovals {
  private pending = new Map<string, Pending>();
  constructor(private client: () => RenderEnvClient | undefined, private host: RenderEnvHost, private now: () => number = Date.now) {}
  private configured(): RenderEnvClient {
    const client = this.client();
    if (!client) throw new RenderEnvError('Render env tools are not configured: the owner must set BOT_UPGRADE_RENDER_API_KEY and BOT_UPGRADE_RENDER_SERVICE_ID.');
    return client;
  }
  private prune(): void {
    for (const [token, request] of this.pending) if (request.expires <= this.now()) { this.pending.delete(token); void this.host.dismiss(request.scope).catch(() => {}); }
  }
  get size(): number { this.prune(); return this.pending.size; }

  async list(): Promise<{ keys: string[]; count: number; note: string }> {
    const keys = await this.configured().names();
    return { keys, count: keys.length, note: 'Names only; this tool never returns values. Use render_env_change to propose a change.' };
  }

  async request(changes: EnvChange[], reason: string): Promise<{ approvalRequested: true; changes: { key: string; action: string }[]; expiresInMinutes: number; note: string }> {
    this.configured();
    if (!Array.isArray(changes) || !changes.length || changes.length > 20) throw new RenderEnvError('Give 1-20 changes.');
    const keys = new Set<string>();
    for (const c of changes) {
      if (!KEY.test(c.key)) throw new RenderEnvError('Each key must be letters, digits and underscores (not starting with a digit), up to 128 characters.');
      if (keys.has(c.key)) throw new RenderEnvError(`Key ${c.key} appears twice; give one change per key.`);
      keys.add(c.key);
      if (c.action === 'set' && (typeof c.value !== 'string' || c.value.length > 32768 || c.value.includes('\0'))) throw new RenderEnvError(`Give a value (up to 32768 characters) for ${c.key}.`);
      if (c.action === 'delete' && c.value !== undefined) throw new RenderEnvError(`Do not give a value when deleting ${c.key}.`);
      if (c.action !== 'set' && c.action !== 'delete') throw new RenderEnvError('Action must be set or delete.');
    }
    const why = reason.trim().slice(0, 500);
    if (!why) throw new RenderEnvError('Give a short reason for the owner.');
    this.prune();
    if (this.pending.size >= 5) throw new RenderEnvError('Five Render env approvals are already waiting for the owner. Wait for a decision or for them to expire (30 minutes).');
    const token = randomBytes(8).toString('hex'), scope = 'renv-' + token.slice(0, 8);
    const lines = changes.map(c => (c.action === 'set' ? `• Set ${c.key} = ${panelValue(c.key, c.value!)}` : `• Delete ${c.key}`) + (STARTUP_KEYS.has(c.key) ? ' (warning: the bot needs this to start)' : ''));
    const text = `Change Render environment variables?\n\n${lines.join('\n')}\n\nReason: ${why}\n\nSecret values are masked; control settings are shown in full. Nothing changes until you tap Apply. "Apply + redeploy" redeploys the live version so the bot restarts with the new values (running work stops); "Apply only" takes effect at the next deploy. Expires in 30 minutes.`;
    const buttons: Buttons = [[button('Apply only', 'renvapply ' + token), button('Apply + redeploy', 'renvdeploy ' + token)], [button('Cancel', 'renvno ' + token)]];
    const request: Pending = { token, changes: changes.map(c => ({ key: c.key, action: c.action, ...(c.action === 'set' ? { value: c.value } : {}) })), reason: why, expires: this.now() + RENDER_ENV_TTL_MS, scope };
    this.pending.set(token, request);
    try { request.panelId = await this.host.panel(text, buttons, scope, RENDER_ENV_TTL_MS); }
    catch { this.pending.delete(token); throw new RenderEnvError('The approval panel could not be sent, so nothing was staged.'); }
    if (request.panelId === undefined) {
      this.pending.delete(token); await this.host.dismiss(scope).catch(() => {});
      throw new RenderEnvError('The approval panel could not be tracked, so it cannot be approved safely; nothing was staged.');
    }
    return { approvalRequested: true, changes: request.changes.map(({ key, action }) => ({ key, action })), expiresInMinutes: RENDER_ENV_TTL_MS / 60_000,
      note: 'Staged only. Nothing changes until the owner taps Apply in Telegram; you cannot press or simulate it. Values are never echoed. Do not claim the change is applied until the host reports it.' };
  }

  /** The owner's tap. Runs only for the exact host panel of the request; single use (removed before acting). */
  async decide(data: string, messageId: number | undefined): Promise<void> {
    const match = RENDER_ENV_CALLBACK.exec(data);
    if (!match) return;
    const [, verb, token] = match;
    const request = this.pending.get(token);
    if (!request) return this.host.say('This Render env approval expired or was already used. Nothing changed; ask for the change again.');
    if (request.panelId === undefined || request.panelId !== messageId) return this.host.say('That button is not on the bot\'s Render env approval panel, so it was ignored. Nothing changed.');
    this.pending.delete(token);
    const changes = request.changes; request.changes = [];
    await this.host.dismiss(request.scope).catch(() => {});
    if (request.expires <= this.now()) return this.host.say('This Render env approval expired after 30 minutes. Nothing changed; ask for the change again.');
    if (verb === 'no') return this.host.say('Render env change cancelled. Nothing changed.');
    const client = this.client();
    if (!client) return this.host.say('Render env changes are not configured, so nothing changed.');
    const done: string[] = [], failed: string[] = [];
    for (const change of changes) {
      try {
        if (change.action === 'set') { await client.set(change.key, change.value!); done.push(`${change.key} set`); }
        else done.push(`${change.key} ${await client.remove(change.key) === 'absent' ? 'was already absent' : 'deleted'}`);
      } catch (error) { failed.push(`${change.key} (${error instanceof RenderEnvError ? error.message.replace(/\.$/, '') : 'failed'})`); }
      finally { change.value = undefined; }
    }
    let text = `Render env: ${done.length ? done.join(', ') : 'nothing applied'}${failed.length ? '. Failed: ' + failed.join(', ') : ''}.`;
    if (verb === 'deploy') {
      if (failed.length) text += ' The redeploy was not started because a change failed; fix it, then redeploy from Render.';
      else {
        try { const deploy = await client.redeployLive(); text += ` Redeploy of the live version ${deploy.commit.slice(0, 7)} started; the bot restarts with the new values in a few minutes.`; }
        catch (error) { text += ` The redeploy could not start (${error instanceof RenderEnvError ? error.message.replace(/\.$/, '') : 'failed'}); the new values apply at the next deploy.`; }
      }
    } else if (done.length) text += ' The new values take effect at the next deploy.';
    await this.host.say(text);
  }
}

export interface RenderEnvTools { list(): Promise<unknown>; request(changes: EnvChange[], reason: string): Promise<unknown> }
type Result = ReturnType<typeof sharedToolResult>;
export function renderEnvTools(ctx: RenderEnvTools | undefined, toolResult: (work: () => unknown | Promise<unknown>) => Result) {
  const run = (work: (c: RenderEnvTools) => Promise<unknown>) => toolResult(async () => {
    if (!ctx) throw new SessionAccessError('Render env tools are unavailable in this context.');
    try { return await work(ctx); } catch (error) { if (error instanceof RenderEnvError) throw new SessionAccessError(error.message); throw error; }
  });
  return [
    tool('render_env_list', 'List the NAMES of the bot\'s own Render service environment variables. Never returns values.', {}, () => run(c => c.list()), { alwaysLoad: true, annotations: { readOnlyHint: true, openWorldHint: true } }),
    tool('render_env_change', 'Propose adding, changing or deleting environment variables of the bot\'s own Render service. Nothing changes now: the owner gets an inline panel (Apply only / Apply + redeploy / Cancel) listing keys and actions with masked values, valid 30 minutes, and the host applies the change through the Render API only after the owner taps Apply. This is the ONLY allowed way to change Render env vars. Values are never echoed back. Report that approval is pending; never claim the change is applied.',
      { changes: z.array(z.object({ key: z.string().regex(KEY), action: z.enum(['set', 'delete']), value: z.string().max(32768).optional() })).min(1).max(20), reason: z.string().min(1).max(500) },
      a => run(c => c.request(a.changes, a.reason)), { alwaysLoad: true, annotations: { destructiveHint: true, openWorldHint: true } }),
  ];
}
