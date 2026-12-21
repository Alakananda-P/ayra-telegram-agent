import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, on, once } from 'node:events';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.js';
import { AgentApiError } from './agent.js';
import { ayraEffort } from './ayra-model.js';
import type { KeyProbe, KeyReason } from './key-pool.js';

const responsesUrl = 'https://api.perplexity.ai/v1/responses';
function failureKind(status: number): KeyReason {
  return status === 401 ? 'authentication_failed' : status === 402 ? 'billing_error'
    : status === 429 ? 'rate_limit' : status === 529 ? 'overloaded' : status >= 500 ? 'server_error'
    : status === 404 ? 'model_not_found' : status === 400 || status === 422 ? 'invalid_request' : 'unknown';
}

export const perplexityProbe: KeyProbe = async (key, signal, model) => {
  const response = await fetch(responsesUrl, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: 'OK', max_output_tokens: 16 }), redirect: 'error', signal,
  });
  await response.body?.cancel();
  return response.ok ? { ok: true } : { ok: false, kind: failureKind(response.status) };
};

// Resolve the native dependency the pinned npm launcher would select. Owning
// the process directly lets us terminate it on Windows without a shell or shim.
function executable() {
  const require = createRequire(import.meta.url);
  const pkg = `@openai/codex-${process.platform}-${process.arch}/package.json`;
  const native = require.resolve(pkg, { paths: [path.dirname(require.resolve('@openai/codex/package.json'))] });
  if (require(native).version !== `0.179.0-${process.platform}-${process.arch}`) throw new Error('Expected Codex 0.179.0.');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const target = process.platform === 'win32' ? 'pc-windows-msvc' : process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl';
  return path.join(path.dirname(native), 'vendor', `${arch}-${target}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
}

// Keep the actual provider credential entirely outside Codex (including its
// config, process environment, rollouts, native tools and helper processes).
function responses(config: Config, model: string, token: string, signal: AbortSignal, instructions: string, failed: (error: AgentApiError) => void) {
  let remaining = config.maxTurns;
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end(); return;
    }
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 32 * 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.model !== model || remaining-- <= 0) { res.writeHead(400).end(); return; }
      // Codex replays the original developer message on resume. Keep volatile
      // context out of new rollouts and refresh the old inline format too.
      for (const item of body.input) {
        if (item.role !== 'developer') continue;
        for (const part of item.content) {
          if (part.text === 'AYRA current context' || part.text?.startsWith("You are AYRA, the owner's Telegram office companion")) part.text = instructions;
        }
      }
      // Perplexity rejects Codex client metadata and expects ungrouped functions.
      delete body.client_metadata;
      if (body.tools) body.tools = body.tools.flatMap((tool: { type: string; tools: unknown[] }) => tool.type === 'namespace' ? tool.tools : tool);
      const effort = ayraEffort(model, config.effort);
      if (effort) body.reasoning = { ...body.reasoning, effort };
      else delete body.reasoning;
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const upstream = await fetch(responsesUrl, {
        method: 'POST', headers: { authorization: `Bearer ${config.perplexityApiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([signal, disconnected.signal]),
      });
      if (!upstream.ok || !upstream.body) {
        failed(new AgentApiError(failureKind(upstream.status), `Perplexity Responses failed (HTTP ${upstream.status}).`));
        await upstream.body?.cancel(); res.writeHead(upstream.status).end(); return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>), res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
}

type Frame = { id?: number | string; method: string; params: Record<string, any> };
export async function codexRpc(config: Config, model: string, cwd: string, signal: AbortSignal, instructions: string) {
  const binary = executable();
  const home = path.resolve(config.dataDir, 'codex-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const token = randomUUID();
  let providerError: AgentApiError | undefined;
  const server = responses(config, model, token, signal, instructions, error => { providerError = error; });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('Codex relay unavailable.'); }
  const env: NodeJS.ProcessEnv = { CODEX_HOME: home, HOME: home, USERPROFILE: home, AYRA_RELAY_KEY: token };
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Avoid inheriting OpenAI's bundled Astra Responses Lite / code-mode
  // capability profile via Codex's namespaced model suffix lookup.
  const catalog = path.join(home, `models-${randomUUID()}.json`);
  try {
    await writeFile(catalog, JSON.stringify({ models: [{ slug: model, display_name: model, supported_reasoning_levels: [],
      shell_type: 'unified_exec', visibility: 'list', supported_in_api: true, priority: 1, support_verbosity: false,
      supports_reasoning_summary_parameter: false, truncation_policy: { mode: 'bytes', limit: 10000 },
      model_messages: { instructions_template: 'You are AYRA. Respect the host sandbox and owner approval requirements.' },
      experimental_supported_tools: [], use_responses_lite: false }] }), { mode: 0o600 });
  } catch (error) { server.close(); throw error; }
  const overrides = [
    `model_catalog_json=${JSON.stringify(catalog)}`, 'features.code_mode=false', 'features.code_mode_only=false', 'features.multi_agent_v2=false',
    'model_provider="perplexity"', `model=${JSON.stringify(model)}`,
    `model_providers.perplexity={name="Perplexity",base_url="http://127.0.0.1:${address.port}/v1",wire_api="responses",env_key="AYRA_RELAY_KEY",request_max_retries=0,stream_max_retries=0}`,
    'check_for_update_on_startup=false', 'analytics.enabled=false', 'web_search="disabled"', 'allow_login_shell=false',
    'features.shell_snapshot=false', 'features.hooks=false', 'shell_environment_policy.exclude=["AYRA_RELAY_KEY"]',
    'agents.enabled=true', 'agents.max_depth=1', 'agents.max_concurrent_threads_per_session=3', `agents.default_subagent_model=${JSON.stringify(model)}`,
  ];
  const stopRelay = () => { server.close(); server.closeAllConnections(); void rm(catalog, { force: true }).catch(() => {}); };
  const start = () => spawn(binary, ['app-server', '--stdio', ...overrides.flatMap(value => ['-c', value])], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] as const,
  });
  let child: ReturnType<typeof start>;
  try { signal.throwIfAborted(); child = start(); } catch (error) { stopRelay(); throw error; }
  const bus = new EventEmitter();
  const messages = on(bus, 'frame', { signal });
  const pending = new Map<number, { resolve: (result: any) => void; reject: (reason: Error) => void; method: string }>();
  let next = 1, closed = false;
  const send = (frame: object) => { if (child.stdin.writable) child.stdin.write(JSON.stringify(frame) + '\n'); };
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    stopRelay();
    for (const waiter of pending.values()) waiter.reject(signal.reason ?? new Error('Codex app-server stopped.'));
    pending.clear();
    bus.emit('frame', null);
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 1000).unref();
    child.once('close', () => clearTimeout(timer));
  };
  child.once('error', close); child.once('close', close); child.stdin.on('error', close); child.stdout.on('error', close);
  signal.addEventListener('abort', close, { once: true });
  createInterface({ input: child.stdout }).on('line', line => {
    if (closed) return;
    try {
      const frame = JSON.parse(line);
      if (frame.method) { bus.emit('frame', frame); return; }
      const waiter = pending.get(frame.id);
      if (!waiter) return;
      pending.delete(frame.id);
      if (frame.error) {
        const error = new Error(`Codex ${waiter.method} failed (${Number(frame.error.code)}).`);
        if (waiter.method === 'thread/resume' && frame.error.code === -32600 && typeof frame.error.message === 'string' &&
          /^no rollout found for thread id [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(frame.error.message)) {
          Object.assign(error, { code: 'THREAD_NOT_FOUND' });
        }
        waiter.reject(error);
      } else waiter.resolve(frame.result);
    } catch { close(); }
  });
  return {
    close,
    get providerError() { return providerError; },
    request(method: string, params: object): Promise<any> {
      if (method === 'turn/start') providerError = undefined;
      if (closed) return Promise.reject(new Error('Codex app-server stopped.'));
      const id = next++;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject, method }); send({ id, method, params }); });
    },
    initialized() { send({ method: 'initialized' }); },
    interrupt(threadId: string, turnId: string) { send({ id: next++, method: 'turn/interrupt', params: { threadId, turnId } }); },
    reply(id: number | string, result?: object) { send(result ? { id, result } : { id, error: { code: -32601, message: 'Unsupported request' } }); },
    async read(): Promise<Frame> {
      const frame = (await messages.next()).value?.[0];
      if (!frame) throw new Error('Codex app-server stopped.');
      return frame;
    },
  };
}
