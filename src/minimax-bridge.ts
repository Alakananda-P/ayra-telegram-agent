/** Second Brain (MiniMax Anthropic-compatible bridge) with automatic rotating backup keys.
 * Sits between the Claude Agent SDK and https://api.minimax.io/anthropic so the CLI receives
 * native Anthropic SSE / tool_use / thinking responses while rotating across configured MiniMax keys. */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { redact } from './safety.js';
import { HELPER_MODEL_PREFIX } from './bridge.js';

export interface MiniMaxOutcome {
  provider: 'minimax';
  model: string;
  keyIndex: number;
  ok: boolean;
  status: number;
}

export interface MiniMaxTarget {
  targetModel: string;
  keys: string[];
  helpers?: Map<string, { model?: string; effort?: string }>;
  onOutcome?: (info: MiniMaxOutcome) => void;
  onRotate?: (info: { fromIndex: number; toIndex: number; status: number; model: string }) => void;
}

const KEY_PREFIX = 'sk-ant-api03-mmbridge-';
const UPSTREAM_BASE = 'https://api.minimax.io/anthropic';
const UPSTREAM_IDLE_MS = 180_000;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const HAIKU_REPLACEMENT_MODEL = 'MiniMax-M3.1-Flash';

function shouldRotate(status: number, detail: string): boolean {
  if (status === 0 || status === 401 || status === 402 || status === 403 || status === 408 || status === 429 || status >= 500) {
    return true;
  }
  return /insufficient|balance|credit|quota|rate.?limit|token.?plan|exceeded/i.test(detail);
}

function anthropicError(status: number, detail: string, secrets: string[]): { httpStatus: number; body: Record<string, unknown> } {
  const safe = redact(detail, secrets).slice(0, 260);
  if (status === 401) return { httpStatus: 401, body: { type: 'error', error: { type: 'authentication_error', message: safe || 'Invalid MiniMax API key' } } };
  if (status === 402 || /insufficient|balance|credit|quota/i.test(safe)) {
    return { httpStatus: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } } };
  }
  if (status === 429) return { httpStatus: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: safe || 'Rate limit exceeded' } } };
  if (status >= 500 || status === 0) return { httpStatus: 500, body: { type: 'error', error: { type: 'api_error', message: safe || 'MiniMax upstream server error' } } };
  return { httpStatus: status || 400, body: { type: 'error', error: { type: 'invalid_request_error', message: safe || 'Invalid request' } } };
}

function rewriteResponseModel(rawJson: string, cliModel: string): string {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    let changed = false;
    if (typeof parsed.model === 'string') {
      parsed.model = cliModel;
      changed = true;
    }
    if (parsed.message && typeof parsed.message === 'object') {
      const msg = parsed.message as Record<string, unknown>;
      if (typeof msg.model === 'string') {
        msg.model = cliModel;
        changed = true;
      }
    }
    return changed ? JSON.stringify(parsed) : rawJson;
  } catch {
    return rawJson;
  }
}

function rewriteSseLine(line: string, cliModel: string): string {
  if (!line.startsWith('data:')) return line;
  const body = line.slice(5).trimStart();
  if (!body || body === '[DONE]' || !body.includes('"model"')) return line;
  return 'data: ' + rewriteResponseModel(body, cliModel);
}

class BodyTooLarge extends Error {}

export class MiniMaxBridge {
  private server?: http.Server;
  private port = 0;
  private attempts = new Map<string, MiniMaxTarget>();
  private cursor = 0;

  constructor(private fetcher: typeof fetch = fetch, private upstreamBase = UPSTREAM_BASE) {}

  get url(): string {
    if (!this.port) throw new Error('MiniMaxBridge has not been started.');
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    if (this.server) return this.url;
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch(err => {
        if (!res.headersSent) {
          const mapped = anthropicError(500, err instanceof Error ? err.message : 'Internal MiniMax bridge error', []);
          res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify(mapped.body));
        } else {
          res.end();
        }
      });
    });
    server.requestTimeout = 300_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('MiniMaxBridge failed to bind TCP port.');
    this.port = addr.port;
    this.server = server;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = undefined;
    this.port = 0;
    this.attempts.clear();
    await new Promise<void>(resolve => s.close(() => resolve()));
  }

  register(target: MiniMaxTarget): { key: string; url: string; release: () => void } {
    const key = KEY_PREFIX + randomBytes(16).toString('hex');
    this.attempts.set(key, target);
    return { key, url: this.url, release: () => { this.attempts.delete(key); } };
  }

  private lookup(req: http.IncomingMessage): MiniMaxTarget | undefined {
    const xKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.replace(/^Bearer\s+/i, '').trim() : '';
    return this.attempts.get(xKey) ?? this.attempts.get(auth);
  }

  private async readBody(req: http.IncomingMessage): Promise<Buffer> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BodyTooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  private resolveModel(cliModel: string, target: MiniMaxTarget): { model: string; helperEffort?: string } {
    if (cliModel.startsWith(HELPER_MODEL_PREFIX)) {
      const spec = target.helpers?.get(cliModel.slice(HELPER_MODEL_PREFIX.length));
      if (spec) return { model: spec.model ?? target.targetModel, ...(spec.effort ? { helperEffort: spec.effort } : {}) };
    }
    if (/^claude-haiku-/i.test(cliModel) && !/flash/i.test(target.targetModel)) {
      return { model: HAIKU_REPLACEMENT_MODEL };
    }
    return { model: target.targetModel };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const target = this.lookup(req);
    if (!target) {
      const mapped = anthropicError(401, 'Unknown MiniMax bridge session key', []);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
      return;
    }

    const reqUrl = req.url ?? '';
    if (req.method !== 'POST' || !reqUrl.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'Not found' } }));
      return;
    }

    let rawBody: Buffer;
    try { rawBody = await this.readBody(req); }
    catch (error) {
      if (!(error instanceof BodyTooLarge)) throw error;
      const mapped = anthropicError(413, `Request is larger than ${MAX_BODY_BYTES} bytes`, []);
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(mapped.body));
      req.destroy();
      return;
    }

    const body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    const isCountTokens = reqUrl.startsWith('/v1/messages/count_tokens');
    const cliModel = String(body.model ?? 'claude-opus-5-5');
    const resolved = this.resolveModel(cliModel, target);
    const rewritten: Record<string, unknown> = { ...body, model: resolved.model };
    if (resolved.helperEffort && rewritten.output_config && typeof rewritten.output_config === 'object') {
      rewritten.output_config = { ...(rewritten.output_config as Record<string, unknown>), effort: resolved.helperEffort };
    }
    const encodedBody = JSON.stringify(rewritten);

    const keys = target.keys.filter(Boolean);
    if (!keys.length) {
      const mapped = anthropicError(401, 'No MiniMax API key configured.', []);
      res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
      return;
    }

    const startIdx = isCountTokens ? (this.cursor % keys.length) : (this.cursor++ % keys.length);
    const attemptIndices = Array.from({ length: keys.length }, (_, offset) => (startIdx + offset) % keys.length);

    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on('close', onClose);

    const upstreamPath = isCountTokens ? '/v1/messages/count_tokens' : '/v1/messages';
    const anthropicVersion = typeof req.headers['anthropic-version'] === 'string' ? req.headers['anthropic-version'] : '2023-06-01';
    let lastStatus = 500;
    let lastDetail = 'MiniMax upstream request failed';

    try {
      for (let i = 0; i < attemptIndices.length; i++) {
        const keyIndex = attemptIndices[i];
        const apiKey = keys[keyIndex];
        const routeAbort = new AbortController();
        let deadline = setTimeout(() => routeAbort.abort(), UPSTREAM_IDLE_MS);
        const touch = () => { clearTimeout(deadline); deadline = setTimeout(() => routeAbort.abort(), UPSTREAM_IDLE_MS); };

        let upstreamRes: Response;
        try {
          upstreamRes = await this.fetcher(`${this.upstreamBase}${upstreamPath}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-api-key': apiKey,
              authorization: `Bearer ${apiKey}`,
              'anthropic-version': anthropicVersion,
            },
            body: encodedBody,
            signal: AbortSignal.any([abort.signal, routeAbort.signal]),
          });
        } catch (err) {
          clearTimeout(deadline);
          lastStatus = 503;
          lastDetail = err instanceof Error ? err.message : 'Network error';
          console.warn('minimax_upstream_error', JSON.stringify({ model: resolved.model, keyIndex, status: 0, detail: redact(lastDetail, keys).slice(0, 240) }));
          target.onOutcome?.({ provider: 'minimax', model: resolved.model, keyIndex, ok: false, status: 0 });
          if (i + 1 < attemptIndices.length && !abort.signal.aborted) {
            target.onRotate?.({ fromIndex: keyIndex, toIndex: attemptIndices[i + 1], status: 0, model: resolved.model });
            continue;
          }
          break;
        }

        if (!upstreamRes.ok) {
          clearTimeout(deadline);
          lastStatus = upstreamRes.status;
          lastDetail = await upstreamRes.text().catch(() => `HTTP ${upstreamRes.status}`);
          console.warn('minimax_upstream_error', JSON.stringify({ model: resolved.model, keyIndex, status: lastStatus, detail: redact(lastDetail, keys).slice(0, 240) }));
          target.onOutcome?.({ provider: 'minimax', model: resolved.model, keyIndex, ok: false, status: lastStatus });
          if (i + 1 < attemptIndices.length && shouldRotate(lastStatus, lastDetail) && !abort.signal.aborted) {
            target.onRotate?.({ fromIndex: keyIndex, toIndex: attemptIndices[i + 1], status: lastStatus, model: resolved.model });
            continue;
          }
          break;
        }

        const isStream = !isCountTokens && rewritten.stream === true;
        if (!isStream) {
          let payloadText: string;
          try { payloadText = await upstreamRes.text(); } finally { clearTimeout(deadline); }
          const responseBody = isCountTokens ? payloadText : rewriteResponseModel(payloadText, cliModel);
          target.onOutcome?.({ provider: 'minimax', model: resolved.model, keyIndex, ok: true, status: 200 });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(responseBody);
          return;
        }

        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const reader = upstreamRes.body?.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: false });
        let sseBuffer = '';
        const flushCompleteLines = () => {
          let idx: number;
          while ((idx = sseBuffer.indexOf('\n')) !== -1) {
            const rawLine = sseBuffer.slice(0, idx);
            sseBuffer = sseBuffer.slice(idx + 1);
            const hasCr = rawLine.endsWith('\r');
            const clean = hasCr ? rawLine.slice(0, -1) : rawLine;
            const outLine = rewriteSseLine(clean, cliModel) + (hasCr ? '\r\n' : '\n');
            if (!res.writableEnded) res.write(outLine);
          }
        };
        try {
          if (reader) {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              touch();
              if (value?.length) {
                sseBuffer += decoder.decode(value, { stream: true });
                flushCompleteLines();
              }
            }
            sseBuffer += decoder.decode();
            flushCompleteLines();
            if (sseBuffer.length && !res.writableEnded) {
              res.write(rewriteSseLine(sseBuffer, cliModel));
            }
          }
          target.onOutcome?.({ provider: 'minimax', model: resolved.model, keyIndex, ok: true, status: 200 });
        } catch {
          target.onOutcome?.({ provider: 'minimax', model: resolved.model, keyIndex, ok: false, status: 500 });
        } finally {
          clearTimeout(deadline);
          res.end();
        }
        return;
      }

      if (isCountTokens) {
        const approx = Math.max(1, Math.ceil(rawBody.length / 4));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: approx }));
        return;
      }

      const mapped = anthropicError(lastStatus, lastDetail, keys);
      res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
    } finally {
      req.off('close', onClose);
    }
  }
}
