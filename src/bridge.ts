import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import http from 'node:http';
import { redact } from './safety.js';
import { isOpenAiBrainModel, supportsFast, supportsReasoningEffort } from './settings.js';

export interface BridgeOutcome { provider: 'openai' | 'perplexity'; model: string; ok: boolean; status: number; costUsd?: number }
/** One route-log line: the model id the CLI asked for and the upstream model that actually answered. */
export interface BridgeRouteEntry extends BridgeOutcome { at: string; cliModel: string }

export interface BridgeTarget {
  targetModel: string;
  fast: boolean;
  effort: string;
  openaiApiKey?: string;
  perplexityApiKey?: string;
  onOutcome?: (info: BridgeOutcome) => void;
  /** Called once per request when a Perplexity model is answered by the OpenAI failover model instead. */
  /** helper: the helper sub-agent whose request failed over (absent for the main chat). unreachable: no HTTP answer at all. */
  onFailover?: (info: { from: string; to: string; status: number; helper?: string; unreachable?: boolean }) => void;
  /** Per-helper model/effort chosen by the parent for the current spawn (keyed by helper name). */
  helpers?: Map<string, { model?: string; effort?: string }>;
}

/** Helper sub-agents are defined with model `claude-helper-<name>`; the CLI passes that id through to the bridge. */
export const HELPER_MODEL_PREFIX = 'claude-helper-';

/** Longest silence allowed from a provider: before the first byte, and between stream chunks. */
export const UPSTREAM_IDLE_MS = 180_000;
/** Largest request body the bridge reads (fix 6); bigger bodies get 413 before they are buffered. */
export const MAX_BRIDGE_BODY_BYTES = 64 * 1024 * 1024;

/** The routing target for one request: a helper request runs on the model/effort its parent chose for it. */
export function helperTarget(target: BridgeTarget, cliModel: string, body: Record<string, unknown>): BridgeTarget {
  if (!cliModel.startsWith(HELPER_MODEL_PREFIX)) return target;
  const spec = target.helpers?.get(cliModel.slice(HELPER_MODEL_PREFIX.length));
  if (!spec) return target;
  if (spec.effort && body.output_config && typeof body.output_config === 'object') delete (body.output_config as Record<string, unknown>).effort;
  return { ...target, targetModel: spec.model ?? target.targetModel, effort: spec.effort ?? target.effort, fast: spec.model ? false : target.fast };
}

/** Requests with a small output budget and no tools (auto-mode safety checks, titles, side queries). */
export const SMALL_REQUEST_TOKENS = 1024;
/** Extra output room for reasoning on small requests: reasoning tokens count toward the cap (5 Dec 2026: Opus spent all
 * 64 safety-check tokens thinking, so auto mode saw an empty verdict and blocked tools as "temporarily unavailable"). */
export const SMALL_REQUEST_HEADROOM = 512;

interface UpstreamRoute {
  provider: 'openai' | 'perplexity';
  url: string;
  apiKey: string;
  model: string;
  isOpenAiFamily: boolean;
  /** OpenAI stand-in for a Perplexity-only model; used only when Perplexity itself is down or out of credit. */
  failover?: boolean;
}

/** OpenAI model that stands in for Perplexity-only models (Claude, Gemini, Kimi...) during a Perplexity outage. */
export const FAILOVER_MODEL = 'gpt-6.2-sol';

/** Upstream answers that mean the provider (not the request) is failing: worth the OpenAI failover. A plain 400
 * (bad request, context overflow) is never failed over, because the same request would fail there too. */
export function failoverWorthy(status: number, detail: string): boolean {
  if (status === 0 || status === 401 || status === 402 || status === 403 || status === 408 || status === 429 || status >= 500) return true;
  return /insufficient.*credit|credit.*(?:low|exhausted)|billing|quota/i.test(detail);
}

const BRIDGE_KEY_PREFIX = 'sk-ant-api03-bridge-';

function sanitizeId(id: string): string {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return id;
  return 'call_' + createHash('sha256').update(id).digest('hex').slice(0, 32);
}

function sanitizeSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchema);
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (['$schema', 'defer_loading', 'cache_control', 'strict', 'examples'].includes(k)) continue;
    out[k] = sanitizeSchema(v);
  }
  if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object')) {
    out.properties = {};
  }
  return out;
}

/** Responses API part for an Anthropic `document` block (PDF or plain text); undefined when unusable. */
export function documentPart(b: Record<string, unknown>): Record<string, unknown> | undefined {
  const s = b.source && typeof b.source === 'object' ? b.source as Record<string, unknown> : undefined;
  if (!s) return undefined;
  const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim() : '';
  if (s.type === 'base64' && typeof s.data === 'string' && s.data) {
    const media = typeof s.media_type === 'string' && s.media_type ? s.media_type : 'application/pdf';
    const ext = media === 'application/pdf' ? 'pdf' : media.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
    const filename = (title.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 80) || 'document') + (title.toLowerCase().endsWith('.' + ext) ? '' : '.' + ext);
    return { type: 'input_file', filename, file_data: `data:${media};base64,${s.data}` };
  }
  if (s.type === 'url' && typeof s.url === 'string' && s.url) return { type: 'input_file', file_url: s.url };
  if (s.type === 'text' && typeof s.data === 'string') return { type: 'input_text', text: (title ? `Document: ${title}\n` : '') + s.data };
  if (s.type === 'content' && Array.isArray(s.content)) {
    const text = s.content.map(c => c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : '').filter(Boolean).join('\n');
    if (text) return { type: 'input_text', text: (title ? `Document: ${title}\n` : '') + text };
  }
  return undefined;
}

function textFromBlocks(blocks: unknown): { text: string; images: string[]; files: Record<string, unknown>[] } {
  if (typeof blocks === 'string') return { text: blocks, images: [], files: [] };
  if (!Array.isArray(blocks)) return { text: '', images: [], files: [] };
  const parts: string[] = [];
  const images: string[] = [];
  const files: Record<string, unknown>[] = [];
  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image' && b.source && typeof b.source === 'object') {
      const s = b.source as Record<string, unknown>;
      if (s.type === 'base64' && typeof s.data === 'string' && typeof s.media_type === 'string') {
        images.push(`data:${s.media_type};base64,${s.data}`);
      } else if (s.type === 'url' && typeof s.url === 'string') {
        images.push(s.url);
      }
    } else if (b.type === 'document') {
      const part = documentPart(b);
      if (part?.type === 'input_text') parts.push(String(part.text));
      else if (part) files.push(part);
    } else if (b.type === 'search_result' && Array.isArray(b.content)) {
      const body = b.content.map(c => c && typeof c === 'object' ? String((c as { text?: unknown }).text ?? '') : '').filter(Boolean).join('\n');
      parts.push(`${String(b.title ?? '')} (${String(b.source ?? '')})\n${body}`.trim());
    }
  }
  return { text: parts.join('\n'), images, files };
}

export function buildResponsesRequest(
  body: Record<string, unknown>,
  route: UpstreamRoute,
  target: BridgeTarget,
  stream: boolean,
): Record<string, unknown> {
  let instructions = '';
  if (typeof body.system === 'string') instructions = body.system;
  else if (Array.isArray(body.system)) {
    instructions = body.system
      .map(b => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join('\n\n');
  }

  const input: unknown[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const m = msg as { role?: unknown; content?: unknown };
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (typeof m.content === 'string') {
      if (m.content) {
        input.push({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: m.content }] });
      }
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    let bufferedContent: Record<string, unknown>[] = [];
    const flushContent = () => {
      if (!bufferedContent.length) return;
      input.push({ type: 'message', role, content: bufferedContent });
      bufferedContent = [];
    };
    const extraImages: string[] = [];
    const extraFiles: Record<string, unknown>[] = [];
    for (const rawBlock of m.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue;
      const b = rawBlock as Record<string, unknown>;
      if (b.type === 'thinking' || b.type === 'redacted_thinking') continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        if (b.text) bufferedContent.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: b.text });
      } else if (b.type === 'image' && role === 'user' && b.source && typeof b.source === 'object') {
        const s = b.source as Record<string, unknown>;
        const imageUrl = s.type === 'base64' && typeof s.data === 'string' && typeof s.media_type === 'string'
          ? `data:${s.media_type};base64,${s.data}`
          : s.type === 'url' && typeof s.url === 'string' ? s.url : '';
        if (imageUrl) bufferedContent.push({ type: 'input_image', image_url: imageUrl });
      } else if (b.type === 'document' && role === 'user') {
        const part = documentPart(b);
        if (part) bufferedContent.push(part);
      } else if (b.type === 'tool_use' && role === 'assistant') {
        flushContent();
        const callId = sanitizeId(String(b.id ?? randomBytes(8).toString('hex')));
        const args = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {});
        input.push({ type: 'function_call', call_id: callId, name: String(b.name ?? ''), arguments: args });
      } else if (b.type === 'tool_result') {
        flushContent();
        const callId = sanitizeId(String(b.tool_use_id ?? ''));
        const { text, images, files } = textFromBlocks(b.content);
        const attached = images.length || files.length ? 'Attached below as a separate message.' : '';
        const out = b.is_error ? `[ERROR] ${text || 'Tool failed'}` : (text || attached || '(empty)');
        input.push({ type: 'function_call_output', call_id: callId, output: out });
        extraImages.push(...images);
        extraFiles.push(...files);
      }
    }
    flushContent();
    if (extraImages.length || extraFiles.length) {
      input.push({
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: extraFiles.length && !extraImages.length ? 'File(s) returned by the tool above:' : extraFiles.length ? 'Image(s) and file(s) returned by the tool above:' : 'Image(s) returned by the tool above:' },
          ...extraImages.map(image_url => ({ type: 'input_image', image_url })),
          ...extraFiles,
        ],
      });
    }
  }

  const tools: unknown[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      if (typeof t.name !== 'string' || !t.name) continue;
      // Anthropic server tools (web_search_2025xxxx, web_fetch, code_execution...) have a versioned type and no
      // input_schema. Providers reject them as functions ("web_search" is reserved); the bridge answers web_search itself.
      if (typeof t.type === 'string' && t.type !== 'custom' && !t.input_schema) continue;
      tools.push({
        type: 'function',
        name: t.name,
        description: typeof t.description === 'string' && t.description ? t.description.slice(0, 1024) : t.name,
        parameters: sanitizeSchema(t.input_schema ?? { type: 'object', properties: {} }),
        strict: false,
      });
    }
  }

  let toolChoice: unknown;
  if (body.tool_choice === 'auto' || (body.tool_choice && typeof body.tool_choice === 'object' && (body.tool_choice as { type?: unknown }).type === 'auto')) {
    toolChoice = 'auto';
  } else if (body.tool_choice === 'any' || (body.tool_choice && typeof body.tool_choice === 'object' && (body.tool_choice as { type?: unknown }).type === 'any')) {
    toolChoice = 'required';
  } else if (body.tool_choice === 'none' || (body.tool_choice && typeof body.tool_choice === 'object' && (body.tool_choice as { type?: unknown }).type === 'none')) {
    toolChoice = 'none';
  } else if (body.tool_choice && typeof body.tool_choice === 'object' && (body.tool_choice as { type?: unknown }).type === 'tool') {
    toolChoice = { type: 'function', name: String((body.tool_choice as { name?: unknown }).name ?? '') };
  }

  const reqEffort = typeof (body.output_config as { effort?: unknown } | undefined)?.effort === 'string'
    ? String((body.output_config as { effort?: unknown }).effort)
    : target.effort;
  const thinkingDisabled = (body.thinking as { type?: unknown } | undefined)?.type === 'disabled';
  // Every bridged model accepted 128k output tokens in a live probe (5 Dec 2026); reasoning tokens count toward it.
  const requestedMax = Number(body.max_tokens) || 8192;
  const small = requestedMax < SMALL_REQUEST_TOKENS && !(Array.isArray(body.tools) && body.tools.length);
  const maxOutputTokens = Math.min(Math.max(requestedMax + (small ? SMALL_REQUEST_HEADROOM : 0), 16), MAX_OUTPUT_TOKENS);
  const outputConfig = body.output_config && typeof body.output_config === 'object' ? body.output_config as Record<string, unknown> : {};
  const format = (outputConfig.format ?? body.output_format) as { type?: unknown; schema?: unknown } | undefined;

  const payload: Record<string, unknown> = {
    model: route.model,
    input: input.length ? input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }],
    max_output_tokens: maxOutputTokens,
    stream,
  };
  if (instructions) payload.instructions = instructions;
  if (tools.length) payload.tools = tools;
  if (toolChoice !== undefined && tools.length) payload.tool_choice = toolChoice;
  const forcedTool = toolChoice === 'required' || (!!toolChoice && typeof toolChoice === 'object');
  const skipReasoning = thinkingDisabled || (forcedTool && !route.isOpenAiFamily);
  if (supportsReasoningEffort(route.model) && small) {
    // Low effort on every small request: no reasoning parameter still lets Gemini/Kimi think past a 64-token cap.
    payload.reasoning = { effort: 'low' };
  } else if (supportsReasoningEffort(route.model) && !skipReasoning && reqEffort) {
    payload.reasoning = { effort: reqEffort };
  }
  if (target.fast && route.isOpenAiFamily && supportsFast(target.targetModel)) {
    payload.service_tier = 'fast';
  }
  if (format && format.type === 'json_schema' && format.schema && typeof format.schema === 'object') {
    payload.text = { format: { type: 'json_schema', name: 'output', schema: sanitizeSchema(format.schema), strict: false } };
  }
  return payload;
}

export const MAX_OUTPUT_TOKENS = 128_000;

/** True when the CLI asks only for Anthropic's server-side web search (its WebSearch tool side query). */
export function isWebSearchRequest(body: Record<string, unknown>): boolean {
  const tools = Array.isArray(body.tools) ? body.tools as Record<string, unknown>[] : [];
  return tools.some(t => t && typeof t.type === 'string' && t.type.startsWith('web_search_'));
}

export interface SearchHit { title: string; url: string; snippet?: string; date?: string }

export const OPENAI_SEARCH_MODEL = 'gpt-6-luna';

/** OpenAI Responses body for one web search (allowed domains map to filters; blocked domains go into the prompt). */
export function openAiSearchBody(query: string, tool: Record<string, unknown> | undefined): Record<string, unknown> {
  const allowed = Array.isArray(tool?.allowed_domains) ? (tool!.allowed_domains as unknown[]).filter((d): d is string => typeof d === 'string').slice(0, 100) : [];
  const blocked = Array.isArray(tool?.blocked_domains) ? (tool!.blocked_domains as unknown[]).filter((d): d is string => typeof d === 'string').slice(0, 100) : [];
  return {
    model: OPENAI_SEARCH_MODEL,
    tools: [{ type: 'web_search', ...(allowed.length ? { filters: { allowed_domains: allowed } } : {}) }],
    tool_choice: 'required',
    include: ['web_search_call.action.sources'],
    max_output_tokens: 3000,
    instructions: 'Search the web once for the query and summarize the results briefly with their source URLs.' + (blocked.length ? ' Never use or cite these domains: ' + blocked.join(', ') + '.' : ''),
    input: query,
  };
}

/** Sources and summary text from an OpenAI web_search response; citations first, then other consulted sources. */
export function parseOpenAiSearch(json: Record<string, unknown>): { hits: SearchHit[]; answer: string } {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const add = (url: unknown, title: unknown) => {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return;
    const clean = url.replace(/([?&])utm_source=openai(&|$)/, (_m, a: string, b: string) => (b ? a : '')).replace(/[?&]$/, '');
    if (seen.has(clean)) return;
    seen.add(clean);
    hits.push({ title: typeof title === 'string' && title.trim() ? title.trim() : clean, url: clean });
  };
  let answer = '';
  const output = Array.isArray(json.output) ? json.output as Record<string, unknown>[] : [];
  for (const item of output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const c of item.content as Record<string, unknown>[]) {
      if (typeof c?.text === 'string') answer += (answer ? '\n' : '') + c.text;
      for (const a of Array.isArray(c?.annotations) ? c.annotations as Record<string, unknown>[] : []) if (a?.type === 'url_citation') add(a.url, a.title);
    }
  }
  for (const item of output) {
    if (item?.type !== 'web_search_call') continue;
    const sources = (item.action as { sources?: unknown } | undefined)?.sources;
    for (const src of Array.isArray(sources) ? sources as Record<string, unknown>[] : []) add(src?.url, src?.title);
  }
  return { hits: hits.slice(0, 10), answer: answer.replace(/\(\[([^\]]+)\]\(([^)]+)\?utm_source=openai\)\)/g, '([$1]($2))') };
}

/** Last user text of a request, for the web search side query ("Perform a web search for the query: ..."). */
export function webSearchQuery(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages as { role?: unknown; content?: unknown }[] : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content : textFromBlocks(m.content).text;
    if (text.trim()) return text.replace(/^\s*Perform a web search for the query:\s*/i, '').trim().slice(0, 2000);
  }
  return '';
}

/** Perplexity Search API body for an Anthropic web_search tool (allowed/blocked domains map to search_domain_filter). */
export function perplexitySearchBody(query: string, tool: Record<string, unknown> | undefined): Record<string, unknown> {
  const allowed = Array.isArray(tool?.allowed_domains) ? (tool!.allowed_domains as unknown[]).filter((d): d is string => typeof d === 'string') : [];
  const blocked = Array.isArray(tool?.blocked_domains) ? (tool!.blocked_domains as unknown[]).filter((d): d is string => typeof d === 'string') : [];
  const filter = [...allowed, ...blocked.map(d => '-' + d)].slice(0, 200);
  return { query, max_results: 10, ...(filter.length ? { search_domain_filter: filter } : {}) };
}

function anthropicErrorPayload(status: number, detail: string, secrets: string[] = []): { httpStatus: number; body: Record<string, unknown> } {
  const safe = redact(detail, secrets).slice(0, 260);
  if (status === 401) return { httpStatus: 401, body: { type: 'error', error: { type: 'authentication_error', message: safe || 'Invalid API key' } } };
  if (status === 402 || /insufficient.*credit|credit.*low|billing/i.test(safe)) {
    return { httpStatus: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } } };
  }
  if (status === 429) return { httpStatus: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: safe || 'Rate limit exceeded' } } };
  if (status === 529) return { httpStatus: 529, body: { type: 'error', error: { type: 'overloaded_error', message: safe || 'Overloaded' } } };
  if (status >= 500 || status === 0) return { httpStatus: 500, body: { type: 'error', error: { type: 'api_error', message: safe || 'Upstream server error' } } };
  return { httpStatus: status || 400, body: { type: 'error', error: { type: 'invalid_request_error', message: safe || 'Invalid request' } } };
}

/** Anthropic usage counts from a Responses usage object. Responses `input_tokens` INCLUDES cached and cache-write
 * tokens; Anthropic `input_tokens` excludes both, so the CLI would otherwise price cached tokens twice (5 Dec 2026 probe). */
export function anthropicUsage(usage: Record<string, unknown>): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  const details = (usage.input_tokens_details ?? {}) as Record<string, unknown>;
  const total = Number(usage.input_tokens ?? 0) || 0;
  const cacheRead = Number(details.cache_read_input_tokens ?? details.cached_tokens ?? 0) || 0;
  const cacheWrite = Number(details.cache_creation_input_tokens ?? details.cache_write_tokens ?? 0) || 0;
  return { input: Math.max(0, total - cacheRead - cacheWrite), output: Number(usage.output_tokens ?? 0) || 0, cacheRead, cacheWrite };
}

/** Rough token estimate of a request body (about 4 characters per token). */
export function approxTokens(body: unknown): number { return Math.ceil(JSON.stringify(body ?? '').length / 4); }

/** True when an upstream 400 means the context window overflowed. OpenAI says context_length_exceeded; Perplexity
 * only answers a bare "invalid request", so a large request (over 150k estimated tokens) is treated the same way. */
export function isContextOverflow(status: number, detail: string, provider: 'openai' | 'perplexity', estimatedTokens: number): boolean {
  if (status !== 400 && status !== 413) return false;
  if (/context_length_exceeded|context window|maximum context|too many tokens|prompt is too long/i.test(detail)) return true;
  return provider === 'perplexity' && estimatedTokens > 150_000 && /invalid request/i.test(detail);
}

export function resolveRoutes(requestedCliModel: string, target: BridgeTarget): UpstreamRoute[] {
  const isInternalHaiku = /^claude-haiku-/i.test(requestedCliModel) && !/haiku/i.test(target.targetModel);
  if (isInternalHaiku) {
    const routes: UpstreamRoute[] = [];
    if (target.perplexityApiKey) {
      routes.push({ provider: 'perplexity', url: 'https://api.perplexity.ai/v1/responses', apiKey: target.perplexityApiKey, model: 'anthropic/claude-haiku-5-5', isOpenAiFamily: false });
    }
    if (target.openaiApiKey) {
      routes.push({ provider: 'openai', url: 'https://api.openai.com/v1/responses', apiKey: target.openaiApiKey, model: 'gpt-6-luna', isOpenAiFamily: true });
    }
    return routes;
  }

  const m = target.targetModel;
  if (isOpenAiBrainModel(m)) {
    const routes: UpstreamRoute[] = [];
    if (target.openaiApiKey) {
      routes.push({ provider: 'openai', url: 'https://api.openai.com/v1/responses', apiKey: target.openaiApiKey, model: m, isOpenAiFamily: true });
    }
    if (target.perplexityApiKey) {
      routes.push({ provider: 'perplexity', url: 'https://api.perplexity.ai/v1/responses', apiKey: target.perplexityApiKey, model: `openai/${m}`, isOpenAiFamily: true });
    }
    return routes;
  }

  const routes: UpstreamRoute[] = [];
  if (target.perplexityApiKey) {
    routes.push({ provider: 'perplexity', url: 'https://api.perplexity.ai/v1/responses', apiKey: target.perplexityApiKey, model: m, isOpenAiFamily: m.startsWith('openai/') });
  }
  if (target.openaiApiKey) {
    routes.push({ provider: 'openai', url: 'https://api.openai.com/v1/responses', apiKey: target.openaiApiKey, model: FAILOVER_MODEL, isOpenAiFamily: true, failover: true });
  }
  return routes;
}

class BodyTooLarge extends Error {}

export class ResponsesBridge {
  private server?: http.Server;
  private port = 0;
  private attempts = new Map<string, BridgeTarget>();
  private fetcher: typeof fetch;

  private routeLog?: (entry: BridgeRouteEntry) => void;

  constructor(fetcher: typeof fetch = fetch, routeLog?: (entry: BridgeRouteEntry) => void) {
    this.fetcher = fetcher;
    this.routeLog = routeLog;
  }

  /** Reports one upstream outcome to the task and to the route log (which real model answered which CLI model). */
  private outcome(target: BridgeTarget, cliModel: string, info: BridgeOutcome): void {
    target.onOutcome?.(info);
    try { this.routeLog?.({ at: new Date().toISOString(), cliModel, ...info }); } catch { /* logging never breaks a request */ }
  }

  get url(): string {
    if (!this.port) throw new Error('ResponsesBridge has not been started.');
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    if (this.server) return this.url;
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch(err => {
        if (!res.headersSent) {
          const mapped = anthropicErrorPayload(500, err instanceof Error ? err.message : 'Internal bridge error');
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
    if (!addr || typeof addr === 'string') throw new Error('Bridge failed to bind TCP port.');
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

  register(target: BridgeTarget): { key: string; url: string; release: () => void } {
    const key = BRIDGE_KEY_PREFIX + randomBytes(16).toString('hex');
    this.attempts.set(key, target);
    return { key, url: this.url, release: () => { this.attempts.delete(key); } };
  }

  private lookupTarget(req: http.IncomingMessage): BridgeTarget | undefined {
    const xKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.replace(/^Bearer\s+/i, '').trim() : '';
    return this.attempts.get(xKey) ?? this.attempts.get(auth);
  }

  private async readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BRIDGE_BODY_BYTES) throw new BodyTooLarge();
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BRIDGE_BODY_BYTES) throw new BodyTooLarge();
      chunks.push(chunk as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let target = this.lookupTarget(req);
    if (!target) {
      const mapped = anthropicErrorPayload(401, 'Unknown bridge session key');
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
      return;
    }

    const reqUrl = req.url ?? '';
    if (req.method === 'POST' && reqUrl.startsWith('/v1/messages/count_tokens')) {
      let body: Record<string, unknown>;
    try { body = await this.readJson(req); }
    catch (error) {
      if (!(error instanceof BodyTooLarge)) throw error;
      const mapped = anthropicErrorPayload(413, `Request is larger than ${MAX_BRIDGE_BODY_BYTES} bytes`);
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(mapped.body));
      req.destroy();
      return;
    }
      const approx = Math.max(1, Math.ceil(JSON.stringify(body).length / 4));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: approx }));
      return;
    }

    if (req.method !== 'POST' || !reqUrl.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'Not found' } }));
      return;
    }

    let body: Record<string, unknown>;
    try { body = await this.readJson(req); }
    catch (error) {
      if (!(error instanceof BodyTooLarge)) throw error;
      const mapped = anthropicErrorPayload(413, `Request is larger than ${MAX_BRIDGE_BODY_BYTES} bytes`);
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(mapped.body));
      req.destroy();
      return;
    }
    const cliModel = String(body.model ?? 'claude-opus-5-5');
    target = helperTarget(target, cliModel, body);
    const stream = body.stream === true;
    const secrets = [target.openaiApiKey ?? '', target.perplexityApiKey ?? ''].filter(Boolean);
    if (isWebSearchRequest(body)) {
      await this.webSearch(body, res, cliModel, stream, target, secrets);
      return;
    }
    const routes = resolveRoutes(cliModel, target);
    if (!routes.length) {
      const mapped = anthropicErrorPayload(401, 'No OpenAI or Perplexity API key configured for this model', secrets);
      res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
      return;
    }

    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on('close', onClose);

    let lastStatus = 500;
    let lastDetail = 'Upstream request failed';
    let unreachable = false;
    let overflow = false;
    const estimated = approxTokens(body.messages) + approxTokens(body.system) + approxTokens(body.tools);

    try {
      let attempted = false;
      for (const route of routes) {
        if (route.failover) {
          if (attempted && !failoverWorthy(lastStatus, lastDetail)) break;
          console.warn('bridge_failover', JSON.stringify({ from: target.targetModel, to: route.model, status: attempted ? lastStatus : 'no_perplexity_key' }));
          const helper = cliModel.startsWith(HELPER_MODEL_PREFIX) ? cliModel.slice(HELPER_MODEL_PREFIX.length) : undefined;
          try { target.onFailover?.({ from: target.targetModel, to: route.model, status: attempted ? lastStatus : 0, ...(helper ? { helper } : {}), ...(attempted && unreachable ? { unreachable: true } : {}) }); } catch { /* notice only */ }
        }
        attempted = true;
        const upstreamBody = buildResponsesRequest(body, route, target, stream);
        // Fix 1: the deadline covers waiting for an answer, and then each silent gap in the stream;
        // a long answer that keeps streaming is never cut at a fixed total time.
        const routeAbort = new AbortController();
        let deadline = setTimeout(() => routeAbort.abort(), UPSTREAM_IDLE_MS);
        const touch = () => { clearTimeout(deadline); deadline = setTimeout(() => routeAbort.abort(), UPSTREAM_IDLE_MS); };
        let upstreamRes: Response;
        try {
          upstreamRes = await this.fetcher(route.url, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${route.apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(upstreamBody),
            signal: AbortSignal.any([abort.signal, routeAbort.signal]),
          });
        } catch (err) {
          clearTimeout(deadline);
          lastStatus = 503; unreachable = true;
          lastDetail = err instanceof Error ? err.message : 'Network error';
          console.warn('bridge_upstream_error', JSON.stringify({
            provider: route.provider, model: route.model, status: 0, stream,
            detail: redact(lastDetail, secrets).slice(0, 300),
          }));
          this.outcome(target, cliModel, { provider: route.provider, model: route.model, ok: false, status: 0 });
          continue;
        }

        if (!upstreamRes.ok) {
          clearTimeout(deadline);
          lastStatus = upstreamRes.status; unreachable = false;
          lastDetail = await upstreamRes.text().catch(() => `HTTP ${upstreamRes.status}`);
          console.warn('bridge_upstream_error', JSON.stringify({
            provider: route.provider, model: route.model, status: upstreamRes.status, stream,
            detail: redact(lastDetail, secrets).slice(0, 300),
          }));
          this.outcome(target, cliModel, { provider: route.provider, model: route.model, ok: false, status: upstreamRes.status });
          if (isContextOverflow(upstreamRes.status, lastDetail, route.provider, estimated)) overflow = true;
          continue;
        }

        if (!stream) {
          let json: Record<string, unknown>;
          try { json = (await upstreamRes.json()) as Record<string, unknown>; } finally { clearTimeout(deadline); }
          const converted = this.convertNonStreamResponse(json, cliModel, route, target);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(converted));
          return;
        }

        try { await this.pipeSse(upstreamRes, res, cliModel, route, target, touch); } finally { clearTimeout(deadline); }
        return;
      }

      if (overflow) {
        // Anthropic's exact wording makes the CLI compact the conversation and retry instead of failing the task.
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${estimated} tokens > ${Math.max(1, estimated - 1)} maximum` } }));
        return;
      }
      const mapped = anthropicErrorPayload(lastStatus, lastDetail, secrets);
      res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
    } finally {
      req.off('close', onClose);
    }
  }

  /** Answers the CLI WebSearch side query with Perplexity Search results in Anthropic server-tool blocks. */
  private async webSearch(body: Record<string, unknown>, res: http.ServerResponse, cliModel: string, stream: boolean, target: BridgeTarget, secrets: string[]): Promise<void> {
    const fail = (status: number, detail: string) => {
      console.warn('bridge_upstream_error', JSON.stringify({ provider: 'bridge', model: 'search', status, stream, detail: redact(detail, secrets).slice(0, 300) }));
      const mapped = anthropicErrorPayload(status, detail, secrets);
      res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
    };
    const query = webSearchQuery(body);
    if (!query) return fail(400, 'Web search query is empty.');
    const tool = (Array.isArray(body.tools) ? body.tools as Record<string, unknown>[] : []).find(t => typeof t?.type === 'string' && String(t.type).startsWith('web_search_'));
    const providers: ('perplexity' | 'openai')[] = [...(target.perplexityApiKey ? ['perplexity' as const] : []), ...(target.openaiApiKey ? ['openai' as const] : [])];
    if (!providers.length) return fail(401, 'Web search needs PERPLEXITY_API_KEY or OPENAI_API_KEY.');
    let hits: SearchHit[] | undefined;
    let answer = '';
    let usedProvider: 'perplexity' | 'openai' = providers[0];
    let lastStatus = 503, lastDetail = 'Web search failed';
    for (const provider of providers) {
      try {
        const found = provider === 'perplexity'
          ? await this.searchPerplexity(query, tool, target.perplexityApiKey!)
          : await this.searchOpenAi(query, tool, target.openaiApiKey!);
        if ('status' in found) {
          lastStatus = found.status; lastDetail = found.detail;
          console.warn('bridge_upstream_error', JSON.stringify({ provider, model: 'search', status: found.status, stream, detail: redact(found.detail, secrets).slice(0, 300) }));
          this.outcome(target, cliModel, { provider, model: 'search', ok: false, status: found.status });
          continue;
        }
        hits = found.hits; answer = found.answer ?? ''; usedProvider = provider;
        break;
      } catch (err) {
        lastStatus = 503; lastDetail = err instanceof Error ? err.message : 'Network error';
        console.warn('bridge_upstream_error', JSON.stringify({ provider, model: 'search', status: 0, stream, detail: redact(lastDetail, secrets).slice(0, 300) }));
        this.outcome(target, cliModel, { provider, model: 'search', ok: false, status: 0 });
      }
    }
    if (!hits) {
      const mapped = anthropicErrorPayload(lastStatus, lastDetail, secrets);
      res.writeHead(mapped.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mapped.body));
      return;
    }
    this.outcome(target, cliModel, { provider: usedProvider, model: 'search', ok: true, status: 200 });
    const toolId = 'srvtoolu_' + randomBytes(12).toString('hex');
    const results = hits.map(h => ({ type: 'web_search_result', title: h.title, url: h.url, encrypted_content: '', page_age: h.date ?? null }));
    // The CLI keeps only title and url from result blocks, so snippets travel in the text block that follows.
    const summary = hits.length
      ? hits.map((h, i) => `${i + 1}. ${h.title}${h.date ? ` (${h.date})` : ''}\n${h.url}\n${(h.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 700)}`).join('\n\n')
      : 'No results found.';
    const label = usedProvider === 'perplexity' ? 'Perplexity Search' : 'OpenAI web search';
    const content = [
      { type: 'server_tool_use', id: toolId, name: 'web_search', input: { query } },
      { type: 'web_search_tool_result', tool_use_id: toolId, content: results },
      { type: 'text', text: `Search results for "${query}" (${label}):\n\n${answer ? answer.trim().slice(0, 4000) + '\n\nSources:\n' : ''}${summary}` },
    ];
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } };
    const msgId = 'msg_' + randomBytes(12).toString('hex');
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: msgId, type: 'message', role: 'assistant', model: cliModel, content, stop_reason: 'end_turn', stop_sequence: null, usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (ev: string, data: unknown) => { if (!res.writableEnded) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); };
    send('message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: cliModel, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, server_tool_use: undefined } } });
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: toolId, name: 'web_search', input: {} } });
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query }) } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('content_block_start', { type: 'content_block_start', index: 1, content_block: content[1] });
    send('content_block_stop', { type: 'content_block_stop', index: 1 });
    send('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: (content[2] as { text: string }).text } });
    send('content_block_stop', { type: 'content_block_stop', index: 2 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage });
    send('message_stop', { type: 'message_stop' });
    res.end();
  }

  private async searchPerplexity(query: string, tool: Record<string, unknown> | undefined, key: string): Promise<{ hits: SearchHit[]; answer?: string } | { status: number; detail: string }> {
    const r = await this.fetcher('https://api.perplexity.ai/search', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(perplexitySearchBody(query, tool)),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) return { status: r.status, detail: await r.text().catch(() => `HTTP ${r.status}`) };
    const json = await r.json() as { results?: unknown };
    return { hits: (Array.isArray(json.results) ? json.results : []).flatMap(x => {
      const h = x as Record<string, unknown>;
      return typeof h?.url === 'string' && h.url ? [{ title: String(h.title ?? h.url), url: h.url, ...(typeof h.snippet === 'string' ? { snippet: h.snippet } : {}), ...(typeof h.date === 'string' ? { date: h.date } : {}) }] : [];
    }) };
  }

  /** OpenAI built-in web_search through the Responses API (fallback when Perplexity is missing or failing). */
  private async searchOpenAi(query: string, tool: Record<string, unknown> | undefined, key: string): Promise<{ hits: SearchHit[]; answer?: string } | { status: number; detail: string }> {
    const r = await this.fetcher('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(openAiSearchBody(query, tool)),
      signal: AbortSignal.timeout(120_000),
    });
    if (!r.ok) return { status: r.status, detail: await r.text().catch(() => `HTTP ${r.status}`) };
    return parseOpenAiSearch(await r.json() as Record<string, unknown>);
  }

  private convertNonStreamResponse(json: Record<string, unknown>, cliModel: string, route: UpstreamRoute, target: BridgeTarget): Record<string, unknown> {
    const content: Record<string, unknown>[] = [];
    let hasToolUse = false;
    const output = Array.isArray(json.output) ? json.output : [];
    for (const rawItem of output) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
            content.push({ type: 'text', text: String((c as { text?: unknown }).text) });
          }
        }
      } else if (item.type === 'function_call') {
        hasToolUse = true;
        let inputObj: Record<string, unknown> = {};
        try { inputObj = JSON.parse(String(item.arguments ?? '{}')) as Record<string, unknown>; } catch {}
        content.push({
          type: 'tool_use',
          id: sanitizeId(String(item.call_id ?? item.id ?? randomBytes(8).toString('hex'))),
          name: String(item.name ?? ''),
          input: inputObj,
        });
      }
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    const usage = (json.usage ?? {}) as Record<string, unknown>;
    const u = anthropicUsage(usage);
    const costUsd = Number((usage.cost as { total_cost?: unknown } | undefined)?.total_cost);
    this.outcome(target, cliModel, { provider: route.provider, model: route.model, ok: true, status: 200, ...(Number.isFinite(costUsd) ? { costUsd } : {}) });
    const incomplete = (json.incomplete_details as { reason?: unknown } | undefined)?.reason === 'max_output_tokens';
    return {
      id: typeof json.id === 'string' ? json.id : 'msg_' + randomBytes(8).toString('hex'),
      type: 'message',
      role: 'assistant',
      model: cliModel,
      content,
      stop_reason: hasToolUse ? 'tool_use' : incomplete ? 'max_tokens' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite },
    };
  }

  private async pipeSse(upstreamRes: Response, res: http.ServerResponse, cliModel: string, route: UpstreamRoute, target: BridgeTarget, touch: () => void = () => {}): Promise<void> {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (ev: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const msgId = 'msg_' + randomBytes(12).toString('hex');
    const serviceTierUsed = target.fast && route.isOpenAiFamily && supportsFast(target.targetModel) ? 'fast' : 'standard';
    send('message_start', {
      type: 'message_start',
      message: {
        id: msgId, type: 'message', role: 'assistant', model: cliModel, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, speed: serviceTierUsed },
      },
    });

    let nextIndex = 0;
    let openTextIndex: number | undefined;
    let textDeltaSeen = false;
    let hasToolUse = false;
    const toolBlocks = new Map<string, { index: number; deltaSeen: boolean; closed: boolean }>();

    const closeText = () => {
      if (openTextIndex !== undefined) {
        send('content_block_stop', { type: 'content_block_stop', index: openTextIndex });
        openTextIndex = undefined;
      }
    };
    const ensureText = () => {
      if (openTextIndex === undefined) {
        openTextIndex = nextIndex++;
        send('content_block_start', { type: 'content_block_start', index: openTextIndex, content_block: { type: 'text', text: '' } });
      }
      return openTextIndex;
    };

    let inputTokens = 0, outputTokens = 0, cachedTokens = 0, cacheWriteTokens = 0;
    let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' = 'end_turn';
    let costUsd: number | undefined;
    let failure: { code: string; message: string } | undefined;
    // Fix 1: only a terminal provider event ends the answer; an early EOF or read error is a failure, never a clean stop.
    let finished = false;

    const reader = upstreamRes.body?.getReader();
    if (!reader) {
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } });
      send('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }

    const dec = new TextDecoder();
    let buf = '';

    const handleEvent = (ev: Record<string, unknown>) => {
      const type = String(ev.type ?? '');
      if (type === 'response.output_text.delta' && typeof ev.delta === 'string' && ev.delta) {
        const idx = ensureText();
        textDeltaSeen = true;
        send('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: ev.delta } });
      } else if (type === 'response.output_text.done' && typeof ev.text === 'string' && ev.text && !textDeltaSeen) {
        const idx = ensureText();
        textDeltaSeen = true;
        send('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: ev.text } });
      } else if (type === 'response.output_item.added' && ev.item && typeof ev.item === 'object') {
        const item = ev.item as Record<string, unknown>;
        if (item.type === 'function_call') {
          closeText();
          hasToolUse = true;
          const itemKey = String(item.id ?? item.call_id ?? ev.output_index ?? nextIndex);
          const idx = nextIndex++;
          toolBlocks.set(itemKey, { index: idx, deltaSeen: false, closed: false });
          send('content_block_start', {
            type: 'content_block_start',
            index: idx,
            content_block: { type: 'tool_use', id: sanitizeId(String(item.call_id ?? item.id ?? itemKey)), name: String(item.name ?? ''), input: {} },
          });
        }
      } else if (type === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
        const itemKey = String(ev.item_id ?? ev.output_index ?? '');
        const tracked = toolBlocks.get(itemKey);
        if (tracked && !tracked.closed && ev.delta) {
          tracked.deltaSeen = true;
          send('content_block_delta', { type: 'content_block_delta', index: tracked.index, delta: { type: 'input_json_delta', partial_json: ev.delta } });
        }
      } else if (type === 'response.output_item.done' && ev.item && typeof ev.item === 'object') {
        const item = ev.item as Record<string, unknown>;
        if (item.type === 'function_call') {
          const itemKey = String(item.id ?? item.call_id ?? ev.output_index ?? '');
          let tracked = toolBlocks.get(itemKey);
          if (!tracked) {
            closeText();
            hasToolUse = true;
            const idx = nextIndex++;
            tracked = { index: idx, deltaSeen: false, closed: false };
            toolBlocks.set(itemKey, tracked);
            send('content_block_start', {
              type: 'content_block_start',
              index: idx,
              content_block: { type: 'tool_use', id: sanitizeId(String(item.call_id ?? item.id ?? itemKey)), name: String(item.name ?? ''), input: {} },
            });
          }
          if (!tracked.deltaSeen) {
            const args = typeof item.arguments === 'string' && item.arguments ? item.arguments : '{}';
            send('content_block_delta', { type: 'content_block_delta', index: tracked.index, delta: { type: 'input_json_delta', partial_json: args } });
          }
          if (!tracked.closed) {
            tracked.closed = true;
            send('content_block_stop', { type: 'content_block_stop', index: tracked.index });
          }
        }
      } else if (type === 'response.completed' && ev.response && typeof ev.response === 'object') {
        finished = true;
        const r = ev.response as Record<string, unknown>;
        const usage = (r.usage ?? {}) as Record<string, unknown>;
        ({ input: inputTokens, output: outputTokens, cacheRead: cachedTokens, cacheWrite: cacheWriteTokens } = anthropicUsage(usage));
        const c = Number((usage.cost as { total_cost?: unknown } | undefined)?.total_cost);
        if (Number.isFinite(c)) costUsd = c;
        if (typeof r.service_tier === 'string') { /* recorded via output */ }
        const incomplete = (r.incomplete_details as { reason?: unknown } | undefined)?.reason === 'max_output_tokens';
        stopReason = hasToolUse ? 'tool_use' : incomplete ? 'max_tokens' : 'end_turn';
      } else if (type === 'response.incomplete' && ev.response && typeof ev.response === 'object') {
        finished = true;
        const r = ev.response as Record<string, unknown>;
        const usage = (r.usage ?? {}) as Record<string, unknown>;
        if (Object.keys(usage).length) ({ input: inputTokens, output: outputTokens, cacheRead: cachedTokens, cacheWrite: cacheWriteTokens } = anthropicUsage(usage));
        const c = Number((usage.cost as { total_cost?: unknown } | undefined)?.total_cost);
        if (Number.isFinite(c)) costUsd = c;
        stopReason = 'max_tokens';
      } else if (type === 'response.failed' || type === 'error') {
        const r = (ev.response && typeof ev.response === 'object' ? ev.response : ev) as Record<string, unknown>;
        const e = (r.error && typeof r.error === 'object' ? r.error : ev) as Record<string, unknown>;
        failure = { code: String(e.code ?? e.type ?? 'server_error'), message: String(e.message ?? 'Upstream stream failed') };
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        touch();
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, '');
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            handleEvent(JSON.parse(payload) as Record<string, unknown>);
          } catch {}
        }
      }
    } catch (err) {
      failure ??= { code: 'stream_interrupted', message: 'Upstream stream was interrupted' + (err instanceof Error && err.name === 'AbortError' ? ' (no data for too long)' : '') + '. The answer is incomplete.' };
    } finally {
      if (!failure && !finished) failure = { code: 'stream_interrupted', message: 'Upstream stream ended before the answer was complete.' };
      closeText();
      for (const tracked of toolBlocks.values()) {
        if (!tracked.closed) {
          tracked.closed = true;
          send('content_block_stop', { type: 'content_block_stop', index: tracked.index });
        }
      }
      if (failure) {
        // A provider failure after the stream started must reach the CLI as an API error, never as an empty answer.
        const secrets = [target.openaiApiKey ?? '', target.perplexityApiKey ?? ''].filter(Boolean);
        const status = /rate|quota|429/i.test(failure.code) ? 429 : /credit|billing|insufficient/i.test(failure.code + failure.message) ? 402 : /overload/i.test(failure.code) ? 529 : 500;
        console.warn('bridge_upstream_error', JSON.stringify({ provider: route.provider, model: route.model, status, stream: true, midStream: true, detail: redact(failure.code + ': ' + failure.message, secrets).slice(0, 300) }));
        this.outcome(target, cliModel, { provider: route.provider, model: route.model, ok: false, status });
        send('error', anthropicErrorPayload(status, failure.message, secrets).body);
      } else {
        this.outcome(target, cliModel, { provider: route.provider, model: route.model, ok: true, status: 200, ...(costUsd !== undefined ? { costUsd } : {}) });
        send('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cachedTokens, cache_creation_input_tokens: cacheWriteTokens, speed: serviceTierUsed },
        });
        send('message_stop', { type: 'message_stop' });
      }
      res.end();
    }
  }
}

/** Route log size cap: past this the file is rotated to `<file>.1` (one old copy kept), so the small /data disk never fills. */
export const ROUTE_LOG_MAX_BYTES = 1_000_000;

/** Appends one JSON line per upstream outcome to `file`; rotates past `maxBytes`. Failures are swallowed. */
export function routeLogWriter(file: string, maxBytes = ROUTE_LOG_MAX_BYTES): (entry: BridgeRouteEntry) => void {
  let size = -1;
  return entry => {
    try {
      if (size < 0) { try { size = statSync(file).size; } catch { size = 0; } }
      const line = JSON.stringify(entry) + '\n';
      const bytes = Buffer.byteLength(line);
      if (size + bytes > maxBytes) { try { renameSync(file, file + '.1'); } catch { /* nothing to rotate */ } size = 0; }
      appendFileSync(file, line, { mode: 0o600 });
      size += bytes;
    } catch { /* logging never breaks a request */ }
  };
}
