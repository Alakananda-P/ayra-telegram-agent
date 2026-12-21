import { setTimeout as delay } from 'node:timers/promises';
import { chunks, maskTokens, redact, type Message } from './safety.js';
import type { Buttons } from './ui.js';
import type { StateStore } from './state.js';
import { Agent, fetch, FormData } from 'undici';
import type { LookupFunction } from 'node:net';
import { telegramChunks, hasMarkdownTable, RICH_MESSAGE_MAX } from './formatting.js';

export function createTelegramDispatcher(lookup?: LookupFunction): Agent {
  // Render's dual-stack fetch attempted an unreachable IPv6 path after the
  // IPv4 attempt timed out; a same-host IPv4-only Telegram probe returned 200.
  return new Agent({ connect: { family: 4, autoSelectFamily: false, lookup } });
}
const telegramDispatcher = createTelegramDispatcher();

export class TelegramError extends Error {
  description?: string;
  constructor(public code: number, public retryAfter = 0, public unchanged = false, public networkCode?: string, public messageMissing = false, public deletionDenied = false, public formatRejected = false) { super(`Telegram request failed (status ${code}).`); }
}

/** telegram_call: owner-chat-only Bot API methods. Admin, webhook/update, payment, business and profile methods are never reachable (profile edits go through set_bot_profile approval). */
export const TELEGRAM_CALL_METHODS = ['sendMessage', 'sendRichMessage', 'editMessageText', 'editMessageCaption', 'editMessageReplyMarkup', 'setMessageReaction', 'pinChatMessage', 'unpinChatMessage', 'unpinAllChatMessages', 'forwardMessage', 'copyMessage', 'forwardMessages', 'copyMessages', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendAudio', 'sendVoice', 'sendAnimation', 'sendVideoNote', 'sendMediaGroup', 'sendSticker', 'sendPoll', 'stopPoll', 'sendDice', 'sendLocation', 'sendVenue', 'sendContact', 'sendChatAction', 'setMyCommands', 'getMyCommands', 'deleteMyCommands', 'setChatMenuButton', 'getChatMenuButton', 'getMe', 'getChat', 'getUserProfilePhotos', 'getFile'];
const NO_CHAT_METHODS = new Set(['getMe', 'getFile', 'getUserProfilePhotos', 'setMyCommands', 'getMyCommands', 'deleteMyCommands']);
export class TelegramCallError extends Error {}
function cleanStrings(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return maskTokens(redact(value, secrets));
  if (Array.isArray(value)) return value.map(v => cleanStrings(v, secrets));
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanStrings(v, secrets)])) : value;
}
/** reply_markup as the object Telegram will receive: a JSON string is parsed (and later re-serialised from the checked object), never passed through unchecked. */
function markupObject(markup: unknown): Record<string, unknown> {
  let value = markup;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new TelegramCallError('reply_markup must be a JSON object (InlineKeyboardMarkup, ReplyKeyboardMarkup, ReplyKeyboardRemove or ForceReply).'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TelegramCallError('reply_markup must be a JSON object (InlineKeyboardMarkup, ReplyKeyboardMarkup, ReplyKeyboardRemove or ForceReply).');
  return value as Record<string, unknown>;
}
/** Callback, login, web-app, payment and request buttons could impersonate bot controls or owner actions: only URL/copy inline buttons and plain-text keyboards pass. */
function checkMarkup(markup: unknown): void {
  if (markup === undefined) return;
  const m = markupObject(markup) as { inline_keyboard?: unknown; keyboard?: unknown };
  const rows = (k: unknown) => Array.isArray(k) && k.every(Array.isArray) ? (k as unknown[][]).flat() : null;
  const inline = m.inline_keyboard === undefined ? [] : rows(m.inline_keyboard), keys = m.keyboard === undefined ? [] : rows(m.keyboard);
  if (!inline || !keys || inline.some(b => !b || typeof b !== 'object' || Object.keys(b).some(k => !['text', 'url', 'copy_text', 'style', 'icon_custom_emoji_id'].includes(k)) || !('url' in b || 'copy_text' in b))
    || keys.some(b => typeof b !== 'string' && (!b || typeof b !== 'object' || Object.keys(b).some(k => !['text', 'style', 'icon_custom_emoji_id'].includes(k)))))
    throw new TelegramCallError('reply_markup may contain only URL/copy-text inline buttons or plain-text keyboard buttons; callback, login, web-app, payment and request buttons are reserved for the bot.');
}
/** Owner-only payload: chat ids forced to the owner, visible strings redacted, other-chat routing (inline/business ids) refused. */
export function telegramCallPayload(method: string, params: Record<string, unknown>, owner: number, botId: number, secrets: string[] = []): Record<string, unknown> {
  if (!TELEGRAM_CALL_METHODS.includes(method)) throw new TelegramCallError(`Telegram method "${method}" is not allowed. Allowed: ${TELEGRAM_CALL_METHODS.join(', ')}. Webhook/update, admin (ban/restrict/promote), payment/stars/gift/business and setMy* profile methods are never available; use set_bot_profile for profile changes.`);
  // A string reply_markup is parsed before redaction and checking; Telegram then receives the checked object only.
  const { reply_markup: markup, ...rest } = params;
  const raw = markup === undefined || markup === null ? rest : { ...rest, reply_markup: markupObject(markup) };
  const p = cleanStrings(raw, secrets) as Record<string, unknown>;
  if ('inline_message_id' in p || 'business_connection_id' in p) throw new TelegramCallError('inline_message_id and business_connection_id are not allowed: telegram_call works only in the owner chat.');
  checkMarkup(p.reply_markup);
  if (!NO_CHAT_METHODS.has(method)) p.chat_id = owner;
  if ('from_chat_id' in p || /^(forward|copy)Message/.test(method)) p.from_chat_id = owner;
  if (p.reply_parameters && typeof p.reply_parameters === 'object') p.reply_parameters = { ...p.reply_parameters as object, chat_id: owner };
  if (/MyCommands$/.test(method)) p.scope = { type: 'chat', chat_id: owner };
  if (method === 'getUserProfilePhotos') { p.user_id ??= owner; if (p.user_id !== owner && p.user_id !== botId) throw new TelegramCallError('getUserProfilePhotos is limited to the owner and this bot.'); }
  return p;
}

/** Game boards need callback buttons, which telegram_call must not send. Only g: buttons, only in the owner chat. */
export const GAME_CALL_METHODS = ['sendMessage', 'editMessageText', 'editMessageReplyMarkup', 'answerCallbackQuery', 'sendPoll', 'stopPoll'];
export function gameCallPayload(method: string, params: Record<string, unknown>, owner: number, secrets: string[]): Record<string, unknown> {
  if (!GAME_CALL_METHODS.includes(method)) throw new TelegramCallError(`Game method "${method}" is not allowed.`);
  if ('inline_message_id' in params || 'business_connection_id' in params) throw new TelegramCallError('inline_message_id and business_connection_id are not allowed.');
  const p = cleanStrings(params, secrets) as Record<string, unknown>;
  if (method === 'answerCallbackQuery') delete p.chat_id; else p.chat_id = owner;
  if (p.reply_markup !== undefined) checkGameMarkup(p.reply_markup);
  if (method === 'sendPoll') {
    if (p.type !== 'quiz') throw new TelegramCallError('Games may send only quiz polls.');
    p.is_anonymous = false;
    delete p.close_date;
    if (typeof p.open_period !== 'number' || !Number.isInteger(p.open_period) || p.open_period < 5 || p.open_period > 600) throw new TelegramCallError('Quiz timer must be 5-600 seconds.');
  }
  return p;
}
function checkGameMarkup(markup: unknown): void {
  if (!markup || typeof markup !== 'object' || Array.isArray(markup)) throw new TelegramCallError('Invalid game keyboard.');
  const rows = (markup as { inline_keyboard?: unknown }).inline_keyboard;
  if (rows === undefined) return;
  if (!Array.isArray(rows) || !rows.every(Array.isArray)) throw new TelegramCallError('Invalid game keyboard.');
  for (const item of (rows as unknown[][]).flat()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TelegramCallError('Invalid game button.');
    if (Object.keys(item).some(k => k !== 'text' && k !== 'callback_data')) throw new TelegramCallError('Game buttons may only set text and callback_data.');
    const data = (item as { callback_data?: unknown }).callback_data;
    if (typeof data !== 'string' || !/^g:[A-Za-z0-9:]{1,40}$/.test(data)) throw new TelegramCallError('Game button data must start with g:.');
  }
}

/** Panels whose buttons approve or cancel a staged action. /new, /fresh and /session keep them on screen until the owner decides. */
export const APPROVAL_PANEL_SCOPES = ['google-', 'profile-', 'upgrade-', 'plan-', 'renv-', 'wa-'];
export function approvalPanelScope(scope: string): boolean { return APPROVAL_PANEL_SCOPES.some(prefix => scope.startsWith(prefix)); }
/** telegram_call uploads at most this many bytes per call (the files are held in memory until Telegram answers). */
export const OWNER_CALL_FILE_LIMIT = 50_000_000;
/** Parameters a telegram_call attachment name may never replace in the multipart form. */
const RESERVED_FORM_FIELDS = new Set(['reply_markup', 'chat_id', 'from_chat_id', 'message_id', 'message_ids', 'reply_parameters', 'business_connection_id', 'inline_message_id', 'message_thread_id', 'direct_messages_topic_id', 'scope', 'user_id']);
/** A Buffer view of the same memory (no copy), for secret scans of large uploads. */
function bytesView(bytes: Uint8Array): Buffer { return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
function containsSecret(bytes: Uint8Array, secrets: string[]): boolean { const view = bytesView(bytes); return secrets.some(secret => !!secret && view.includes(secret)); }
/** Upload body without the extra Uint8Array copy (Blob copies the bytes once). */
function blobOf(bytes: Uint8Array): Blob { return new Blob([bytes as Uint8Array<ArrayBuffer>]); }

export interface MessageListOptions { limit?: number; beforeMessageId?: number; messageId?: number; includeUi?: boolean }
export interface MessageDeletion { deleted: number[]; alreadyMissing: number[]; failed: { id: number; reason: string }[] }

function networkCode(error: unknown): string {
  const e = error as { name?: string; cause?: { code?: string } };
  const code = e?.cause?.code;
  if (code && ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) return code;
  return e?.name === 'TimeoutError' ? 'TIMEOUT' : e?.name === 'AbortError' ? 'ABORTED' : 'NETWORK';
}

export interface BotProfile { id: number; username?: string; name: string; description: string; shortDescription: string; photoCount: number }
export interface ProfileChange { name?: string; description?: string; shortDescription?: string; removePhoto?: boolean; photo?: { name: string; bytes: Uint8Array } }
function profileText(text: string, max: number, label: string): string { if (text.length > max) throw new Error(`${label} must be at most ${max} characters.`); return text; }
/** JPG -> InputProfilePhotoStatic, MP4 -> InputProfilePhotoAnimated. */
export function profilePhotoKind(name: string): 'static' | 'animated' {
  if (/\.jpe?g$/i.test(name)) return 'static';
  if (/\.mp4$/i.test(name)) return 'animated';
  throw new Error('Profile photo must be a .jpg/.jpeg image or an .mp4 animation.');
}

export class Telegram {
  timeline?: StateStore;
  /** Native rich-message tables (sendRichMessage); switched off for the process if the Bot API does not know the method. */
  richTables = true;
  private uiWork: Promise<unknown> = Promise.resolve();
  private clearing?: Promise<void>;
  constructor(private token: string, private secrets: string[], private base = 'https://api.telegram.org', private dispatcher = telegramDispatcher) {}

  async call<T = unknown>(method: string, payload: Record<string, unknown> | FormData = {}, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const form = payload instanceof FormData;
      const response = await fetch(`${this.base}/bot${this.token}/${method}`, {
        dispatcher: this.dispatcher,
        method: 'POST', headers: form ? undefined : { 'Content-Type': 'application/json' },
        body: form ? payload : JSON.stringify(payload),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
      }).catch(error => { throw new TelegramError(0, 0, false, networkCode(error)); });
      const body = await response.json().catch(() => { throw new TelegramError(response.status); }) as {
        ok: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number };
      };
      if (response.ok && body.ok) {
        const sent = body.result as { message_id?: number; date?: number; text?: string; caption?: string; document?: { file_name?: string }; chat?: { id: number } } | undefined;
        if (this.timeline && method.startsWith('send') && sent?.message_id) {
          const ids = this.timeline.data.visibleMessageIds ??= [];
          if (!ids.includes(sent.message_id)) ids.push(sent.message_id);
          const chat = Number(sent.chat?.id ?? (form ? (payload as FormData).get('chat_id') : (payload as Record<string, unknown>).chat_id));
          const preview = sent.text ?? sent.caption ?? (sent.document?.file_name ? '[File: ' + sent.document.file_name + ']' : undefined) ?? String(form ? (payload as FormData).get('caption') ?? '' : (payload as Record<string, unknown>).text ?? (payload as Record<string, unknown>).caption ?? '');
          this.rememberSent(chat, sent.message_id, preview, sent.date ? sent.date * 1000 : Date.now(), method.slice(4).toLowerCase());
          await this.timeline.save();
        }
        if (this.timeline && method === 'editMessageText' && !form) {
          const p = payload as Record<string, unknown>;
          const record = this.timeline.data.botMessages?.find(m => m.chat === Number(p.chat_id) && m.id === Number(p.message_id));
          if (record) { record.preview = redact(String(p.text ?? ''), [this.token, ...this.secrets]).slice(0, 1000); await this.timeline.save(); }
        }
        return body.result as T;
      }
      const code = body.error_code ?? response.status;
      const retryAfter = body.parameters?.retry_after ?? 0;
      // Only retry explicit rate-limit rejections, not ambiguous sent messages.
      if (code === 429 && retryAfter > 0 && retryAfter <= 10 && attempt < 2) {
        await delay(retryAfter * 1000, undefined, { signal });
        continue;
      }
      throw Object.assign(new TelegramError(code, retryAfter, code === 400 && /message is not modified/i.test(body.description ?? ''), undefined, code === 400 && /message to delete not found/i.test(body.description ?? ''), code === 400 && /message (?:can't|cannot|can not) be deleted|message is too old/i.test(body.description ?? ''), code === 400 && /can't parse entities|cannot parse entities|unsupported start tag|can't find end tag/i.test(body.description ?? '')), { description: body.description?.slice(0, 300) });
    }
    throw new TelegramError(429);
  }

  async send(chat: number, text: string): Promise<void> {
    const safe = redact(text, [this.token, ...this.secrets]);
    // W49-12: a reply with a markdown table goes out as one native rich message (real table, headings, lists).
    // If Telegram refuses it, the reply falls back to the classic HTML chunks below; nothing is lost.
    if (this.richTables && hasMarkdownTable(safe) && safe.length <= RICH_MESSAGE_MAX) {
      try { await this.call('sendRichMessage', { chat_id: chat, rich_message: { markdown: safe, skip_entity_detection: true } }); return; }
      catch (error) { if (!(error instanceof TelegramError) || ![400, 404].includes(error.code)) throw error; if (error.code === 404) this.richTables = false; }
    }
    const parts = telegramChunks(safe);
    for (let i = 0; i < parts.length; i++) {
      const payload = { chat_id: chat, link_preview_options: { is_disabled: true } };
      try { await this.call('sendMessage', { ...payload, text: parts[i].html, parse_mode: 'HTML' }); }
      catch (error) {
        if (!(error instanceof TelegramError) || !error.formatRejected) throw error;
        await this.call('sendMessage', { ...payload, text: parts[i].plain });
      }
      if (i < parts.length - 1) await delay(1100);
    }
  }

  async temporary(chat: number, text: string): Promise<number> {
    const result = await this.call<{ message_id: number }>('sendMessage', { chat_id: chat, text, disable_notification: true });
    return result.message_id;
  }

  async edit(chat: number, id: number, text: string): Promise<void> {
    await this.call('editMessageText', { chat_id: chat, message_id: id, text: redact(text, [this.token, ...this.secrets]) });
  }

  async remove(chat: number, id: number, signal?: AbortSignal): Promise<void> {
    await this.call('deleteMessage', { chat_id: chat, message_id: id }, signal);
    await this.forgetUi(chat, id, true);
  }

  private rememberSent(chat: number, id: number, preview: string, sentAt: number, kind: string): void {
    if (!this.timeline || !Number.isSafeInteger(chat) || chat <= 0 || !Number.isSafeInteger(id) || id <= 0) return;
    const records = this.timeline.data.botMessages ??= [];
    if (!records.some(m => m.chat === chat && m.id === id)) records.push({ id, chat, sentAt, preview: redact(preview, [this.token, ...this.secrets]).slice(0, 1000), kind });
    this.timeline.data.botMessages = records.slice(-2000);
  }

  async rememberBotReply(chat: number, message: Message): Promise<boolean> {
    if (!this.timeline || message.from?.id !== Number(this.token.split(':')[0]) || message.chat.id !== chat || message.chat.type !== 'private' || !Number.isSafeInteger(message.message_id) || message.message_id! <= 0 || !Number.isSafeInteger(message.date) || message.date! <= 0) return false;
    this.rememberSent(chat, message.message_id!, message.text ?? message.caption ?? '[Bot attachment]', message.date! * 1000, message.text ? 'message' : 'attachment');
    const ids = this.timeline.data.visibleMessageIds ??= []; if (!ids.includes(message.message_id!)) ids.push(message.message_id!);
    await this.timeline.save(); return true;
  }

  listBotMessages(chat: number, options: MessageListOptions = {}) {
    const visible = new Set(this.timeline?.data.visibleMessageIds ?? []);
    const ui = new Set([...(this.timeline?.data.uiMessages ?? []).filter(m => m.chat === chat).map(m => m.id), ...(this.timeline?.data.indicatorIds ?? [])]);
    const records = (this.timeline?.data.botMessages ?? []).filter(m => m.chat === chat && visible.has(m.id) && (options.messageId === undefined || m.id === options.messageId) && (options.beforeMessageId === undefined || m.id < options.beforeMessageId) && (options.includeUi || !ui.has(m.id))).sort((a, b) => b.id - a.id);
    return { messages: records.slice(0, Math.max(1, Math.min(50, options.limit ?? 20))).map(({ chat: _chat, ...m }) => ({ ...m, deletable: Date.now() - m.sentAt < 48 * 3600000 })), total: records.length,
      note: 'Only verified outgoing bot messages are listed. Telegram deletion normally requires age under 48 hours. Reply to an older unlisted bot message to identify it. Saved sessions and memory are separate.' };
  }

  async deleteBotMessages(chat: number, ids: number[], signal?: AbortSignal): Promise<MessageDeletion> {
    if (!ids.length || ids.length > 20 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Choose 1-20 valid message IDs from list_telegram_messages.');
    const result: MessageDeletion = { deleted: [], alreadyMissing: [], failed: [] };
    for (const id of new Set(ids)) {
      signal?.throwIfAborted();
      const record = this.timeline?.data.botMessages?.find(m => m.chat === chat && m.id === id);
      if (!record) { result.failed.push({ id, reason: 'untracked_or_not_owned' }); continue; }
      if (Date.now() - record.sentAt >= 48 * 3600000) { result.failed.push({ id, reason: 'too_old' }); continue; }
      // A pending approval panel stays until the owner decides (the host removes it after the tap or at expiry).
      if (this.timeline?.data.uiMessages?.some(m => m.chat === chat && m.id === id && m.kind === 'panel' && approvalPanelScope(m.scope))) { result.failed.push({ id, reason: 'pending_approval_panel' }); continue; }
      try { await this.remove(chat, id, signal); result.deleted.push(id); }
      catch (error) {
        signal?.throwIfAborted();
        if (error instanceof TelegramError && error.messageMissing) { await this.forgetUi(chat, id, true); result.alreadyMissing.push(id); }
        else result.failed.push({ id, reason: error instanceof TelegramError && error.code >= 400 && error.code < 500 ? 'telegram_rejected' : 'unconfirmed' });
      }
    }
    return result;
  }

  /** D1: a quick receipt reaction on an owner message the bot handles. */
  /** emoji null clears the bot's reaction on that message. */
  async react(chat: number, id: number, emoji: string | null = '👀'): Promise<void> { await this.call('setMessageReaction', { chat_id: chat, message_id: id, reaction: emoji ? [{ type: 'emoji', emoji }] : [] }); }

  async typing(chat: number, action: 'typing' | 'upload_document' | 'upload_photo' = 'typing'): Promise<void> { await this.call('sendChatAction', { chat_id: chat, action }); }

  async panel(chat: number, text: string, buttons: Buttons, editId?: number, scope = 'controls', ttlMs?: number): Promise<void> {
    return this.serializeUi(async () => {
      // A callback can arrive from a panel already captured by a chat switch.
      // Never edit that panel: the cleanup worker may be deleting it right now.
      if (editId !== undefined && (this.timeline?.data.pendingMessageCleanup?.some(m => m.chat === chat && m.id === editId) || this.timeline?.data.undeletableMessageIds?.includes(editId))) editId = undefined;
      editId ??= this.timeline?.data.uiMessages?.findLast(m => m.chat === chat && m.kind === 'panel' && m.scope === scope)?.id;
    const payload = { chat_id: chat, text: redact(text, [this.token, ...this.secrets]),
      reply_markup: { inline_keyboard: buttons.map(row => row.map(b => ({ ...b, text: redact(b.text, [this.token, ...this.secrets]) }))) }, link_preview_options: { is_disabled: true } };
    let id = editId;
    if (editId !== undefined) {
      try { await this.call('editMessageText', { ...payload, message_id: editId }); }
      catch (e) {
        if (!(e instanceof TelegramError) || (!e.unchanged && e.code !== 400)) throw e;
        if (!e.unchanged) { await this.forgetUi(chat, editId); id = undefined; }
      }
      // A removed/too-old panel is replaced. Ordinary navigation edits in place.
    }
    if (id === undefined) id = (await this.call<{ message_id: number }>('sendMessage', payload)).message_id;
    await this.trackUi(chat, id, 'panel', scope, ttlMs);
    for (const previous of this.timeline?.data.uiMessages ?? []) {
      if (previous.chat === chat && previous.kind === 'panel' && previous.scope === scope && previous.id !== id) previous.expiresAt = Date.now();
    }
    await this.cleanupUi(chat, Date.now());
    });
  }

  private serializeUi<T>(action: () => Promise<T>): Promise<T> {
    const task = this.uiWork.then(action); this.uiWork = task.catch(() => {}); return task;
  }
  private async trackUi(chat: number, id: number, kind: 'panel' | 'notice', scope: string, ttlMs = 300000): Promise<void> {
    if (!this.timeline) return;
    const list = this.timeline.data.uiMessages ??= [];
    const previous = list.find(m => m.chat === chat && m.id === id);
    const record = { id, chat, kind, scope, createdAt: previous?.createdAt ?? Date.now(), expiresAt: Date.now() + ttlMs };
    if (previous) Object.assign(previous, record, { retryAt: undefined, attempts: undefined }); else list.push(record);
    await this.timeline.save();
  }
  private async forgetUi(chat: number, id: number, deleted = false): Promise<void> {
    if (!this.timeline) return;
    this.timeline.data.uiMessages = this.timeline.data.uiMessages?.filter(m => m.chat !== chat || m.id !== id);
    if (deleted) this.timeline.data.visibleMessageIds = this.timeline.data.visibleMessageIds?.filter(m => m !== id);
    if (deleted) this.timeline.data.botMessages = this.timeline.data.botMessages?.filter(m => m.chat !== chat || m.id !== id);
    await this.timeline.save();
  }
  async notice(chat: number, text: string, scope = 'notices', ttlMs = 300000): Promise<void> {
    return this.serializeUi(async () => {
      for (const part of chunks(redact(text, [this.token, ...this.secrets]))) {
        const sent = await this.call<{ message_id: number }>('sendMessage', { chat_id: chat, text: part, disable_notification: true, link_preview_options: { is_disabled: true } });
        await this.trackUi(chat, sent.message_id, 'notice', scope, ttlMs);
      }
    });
  }
  async dismiss(chat: number, scope?: string, graceMs = 0): Promise<void> {
    return this.serializeUi(async () => {
      if (!this.timeline) return;
      const due = Date.now() + graceMs;
      let changed = false;
      for (const m of this.timeline.data.uiMessages ?? []) if (m.chat === chat && (scope === undefined || m.scope === scope)) { m.expiresAt = Math.min(m.expiresAt, due); changed = true; }
      if (changed) await this.timeline.save();
      if (!graceMs) await this.cleanupUi(chat, Date.now());
    });
  }
  async cleanup(chat: number, now = Date.now()): Promise<void> {
    await this.serializeUi(() => this.cleanupUi(chat, now));
    // Deliberately outside uiWork: slow history deletion cannot block menus.
    if (!this.clearing) this.clearing = this.cleanupOldView(chat, now).finally(() => { this.clearing = undefined; });
    await this.clearing;
  }
  private async cleanupUi(chat: number, now: number): Promise<void> {
    if (!this.timeline) return;
    const due = (this.timeline.data.uiMessages ?? []).filter(m => m.chat === chat && m.expiresAt <= now && (m.retryAt ?? 0) <= now).slice(0, 20);
    let removed = 0;
    for (const m of due) {
      try { await this.remove(chat, m.id); removed++; }
      catch (e) {
        if (e instanceof TelegramError && e.code === 400) { await this.forgetUi(chat, m.id); continue; }
        m.attempts = (m.attempts ?? 0) + 1;
        m.retryAt = now + Math.min(300000, 5000 * 2 ** Math.min(m.attempts, 6));
        await this.timeline.save();
        break; // Do not flood an unavailable or rate-limited Telegram endpoint.
      }
    }
    if (removed) console.log(`Temporary UI cleanup: removed=${removed}.`);
  }

  async acknowledge(id: string): Promise<void> { await this.call('answerCallbackQuery', { callback_query_id: id }); }

  /** The message id of the current host panel for a scope (approval buttons are honoured only from it). */
  panelMessageId(chat: number, scope: string): number | undefined {
    let current: { id: number; expiresAt: number } | undefined;
    // panel() expires older panels of the same scope, so the current one has the latest expiry.
    for (const m of this.timeline?.data.uiMessages ?? []) if (m.chat === chat && m.kind === 'panel' && m.scope === scope && (!current || m.expiresAt >= current.expiresAt)) current = m;
    return current?.id;
  }

  async queueClear(chat: number): Promise<void> {
    if (!this.timeline) return;
    const data = this.timeline.data, retired = new Set(data.undeletableMessageIds ?? []);
    // Pending approval panels stay: clearing the view must not silently drop a decision the owner still has to make.
    const keep = new Set((data.uiMessages ?? []).filter(m => m.chat === chat && approvalPanelScope(m.scope)).map(m => m.id));
    const ids = new Set((data.visibleMessageIds ?? []).filter(id => Number.isSafeInteger(id) && id > 0 && !keep.has(id)));
    const pending = data.pendingMessageCleanup ??= [];
    const queued = new Set(pending.filter(m => m.chat === chat).map(m => m.id));
    for (const id of ids) if (!retired.has(id) && !queued.has(id)) pending.push({ chat, id });
    // Stop panel() reusing an old message that is about to be deleted. Messages
    // sent after this snapshot are not part of this cleanup request.
    data.uiMessages = data.uiMessages?.filter(m => m.chat !== chat || !ids.has(m.id));
    await this.timeline.save();
    console.log(JSON.stringify({ event: 'telegram_view_cleanup_queued', pending: pending.filter(m => m.chat === chat).length, retired: retired.size }));
  }

  private async cleanupOldView(chat: number, now: number): Promise<void> {
    if (!this.timeline) return;
    const data = this.timeline.data;
    const selected = (data.pendingMessageCleanup ?? []).filter(m => m.chat === chat && (m.retryAt ?? 0) <= now).sort((a, b) => b.id - a.id).slice(0, 100);
    if (!selected.length) return;
    let deleted = 0, unavailable = 0, deferred = 0;
    const finish = (id: number, retired = false) => {
      data.pendingMessageCleanup = data.pendingMessageCleanup?.filter(m => m.chat !== chat || m.id !== id);
      if (retired) {
        const ids = data.undeletableMessageIds ??= []; if (!ids.includes(id)) ids.push(id);
        unavailable++;
      } else {
        data.visibleMessageIds = data.visibleMessageIds?.filter(m => m !== id);
        data.botMessages = data.botMessages?.filter(m => m.chat !== chat || m.id !== id);
        deleted++;
      }
      data.uiMessages = data.uiMessages?.filter(m => m.chat !== chat || m.id !== id);
    };
    const defer = (ids: number[], error: unknown) => {
      const chosen = new Set(ids);
      for (const record of data.pendingMessageCleanup ?? []) if (record.chat === chat && chosen.has(record.id)) {
        record.attempts = (record.attempts ?? 0) + 1;
        record.retryAt = now + Math.max(Math.min(300000, 5000 * 2 ** Math.min(record.attempts, 6)), error instanceof TelegramError ? error.retryAfter * 1000 : 0);
        deferred++;
      }
    };
    // Known timestamps avoid futile API calls for already-expired bot output.
    const expired = new Set((data.botMessages ?? []).filter(m => m.chat === chat && now - m.sentAt >= 48 * 3600000).map(m => m.id));
    const ids = selected.filter(m => !expired.has(m.id)).map(m => m.id);
    for (const m of selected) if (expired.has(m.id)) finish(m.id, true);
    const signal = AbortSignal.timeout(8000);
    try {
      if (ids.length) try {
        await this.call('deleteMessages', { chat_id: chat, message_ids: ids }, signal);
        for (const id of ids) finish(id);
      } catch (error) {
        if (!(error instanceof TelegramError) || error.code !== 400) defer(ids, error);
        else {
          // Bound each maintenance pass. One permanent old-message rejection
          // cannot lead to hundreds of sequential requests in the polling loop.
          for (const id of ids.slice(0, 20)) {
            if (signal.aborted) break;
            try { await this.call('deleteMessage', { chat_id: chat, message_id: id }, signal); finish(id); }
            catch (e) {
              if (e instanceof TelegramError && e.messageMissing) finish(id);
              else if (e instanceof TelegramError && e.deletionDenied) finish(id, true);
              else { defer([id], e); break; }
            }
          }
        }
      }
    } finally {
      await this.timeline.save();
      console.log(JSON.stringify({ event: 'telegram_view_cleanup', deleted, unavailable, deferred, pending: data.pendingMessageCleanup?.filter(m => m.chat === chat).length ?? 0 }));
    }
  }

  async clear(chat: number, includeLegacy = false): Promise<boolean> {
    if (!this.timeline) return false;
    if (includeLegacy) {
      const last = await this.temporary(chat, 'Preparing your new workspace…');
      // Explicit one-time owner-requested reset of this dedicated private chat.
      this.timeline.data.visibleMessageIds = Array.from({ length: last }, (_, i) => i + 1);
      await this.timeline.save();
    }
    const ids = [...new Set(this.timeline.data.visibleMessageIds ?? [])];
    const remaining: number[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      try { await this.call('deleteMessages', { chat_id: chat, message_ids: batch }); }
      catch (error) {
        if (!(error instanceof TelegramError) || error.code !== 400) { remaining.push(...batch); continue; }
        // One old message can reject the entire batch. Still remove the newer
        // messages that Telegram permits instead of leaving the whole view.
        for (const id of batch) {
          try { await this.remove(chat, id); } catch { remaining.push(id); }
        }
      }
    }
    this.timeline.data.visibleMessageIds = remaining;
    this.timeline.data.botMessages = this.timeline.data.botMessages?.filter(m => m.chat !== chat || remaining.includes(m.id));
    this.timeline.data.uiMessages = this.timeline.data.uiMessages?.filter(m => remaining.includes(m.id));
    await this.timeline.save();
    return remaining.length === 0;
  }

  async sendFile(chat: number, name: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > 49_000_000) throw new Error('File exceeds the 49 MB transfer limit.');
    if (containsSecret(bytes, [this.token, ...this.secrets])) throw new Error('File contains a configured secret; transfer refused.');
    const form = new FormData();
    form.set('chat_id', String(chat));
    form.set('document', blobOf(bytes), name);
    await this.call('sendDocument', form);
  }
  async sendPhoto(chat: number, name: string, bytes: Uint8Array, caption = ''): Promise<void> {
    if (bytes.byteLength > 9_500_000) return this.sendFile(chat, name, bytes);
    if (containsSecret(bytes, [this.token, ...this.secrets])) throw new Error('Image contains a configured secret.');
    const form = new FormData(); form.set('chat_id', String(chat));
    form.set('photo', blobOf(bytes), name);
    if (caption) form.set('caption', redact(caption, [this.token, ...this.secrets]).slice(0, 1000));
    await this.call('sendPhoto', form);
  }

  // E1: bot profile (Bot API 10.5). Text fields are length-checked before any request.
  async getMe(): Promise<{ id: number; username?: string; first_name: string }> { return this.call('getMe'); }
  async getMyName(language_code?: string): Promise<string> { return (await this.call<{ name: string }>('getMyName', language_code ? { language_code } : {})).name; }
  async setMyName(name: string, language_code?: string): Promise<void> { await this.call('setMyName', { name: profileText(name, 64, 'Name'), ...(language_code ? { language_code } : {}) }); }
  async getMyDescription(language_code?: string): Promise<string> { return (await this.call<{ description: string }>('getMyDescription', language_code ? { language_code } : {})).description; }
  async setMyDescription(description: string, language_code?: string): Promise<void> { await this.call('setMyDescription', { description: profileText(description, 512, 'Description'), ...(language_code ? { language_code } : {}) }); }
  async getMyShortDescription(language_code?: string): Promise<string> { return (await this.call<{ short_description: string }>('getMyShortDescription', language_code ? { language_code } : {})).short_description; }
  async setMyShortDescription(short_description: string, language_code?: string): Promise<void> { await this.call('setMyShortDescription', { short_description: profileText(short_description, 120, 'Short description'), ...(language_code ? { language_code } : {}) }); }
  async getUserProfilePhotos(user_id: number, limit = 1): Promise<{ total_count: number }> { return this.call('getUserProfilePhotos', { user_id, limit }); }
  async removeMyProfilePhoto(): Promise<void> { await this.call('removeMyProfilePhoto'); }
  async setMyProfilePhoto(name: string, bytes: Uint8Array): Promise<void> {
    const kind = profilePhotoKind(name);
    if (bytes.byteLength > 10_000_000) throw new Error('Profile photo exceeds 10 MB.');
    if (containsSecret(bytes, [this.token, ...this.secrets])) throw new Error('Profile photo contains a configured secret.');
    const form = new FormData();
    form.set('photo', JSON.stringify(kind === 'static' ? { type: 'static', photo: 'attach://file' } : { type: 'animated', animation: 'attach://file' }));
    form.set('file', blobOf(bytes), kind === 'static' ? 'profile.jpg' : 'profile.mp4');
    await this.call('setMyProfilePhoto', form);
  }
  async botProfile(): Promise<BotProfile> {
    const me = await this.getMe();
    const [name, description, shortDescription, photos] = await Promise.all([this.getMyName(), this.getMyDescription(), this.getMyShortDescription(), this.getUserProfilePhotos(me.id)]);
    return { id: me.id, username: me.username, name, description, shortDescription, photoCount: photos.total_count };
  }
  async applyProfile(change: ProfileChange): Promise<string[]> {
    const done: string[] = [];
    if (change.name !== undefined) { await this.setMyName(change.name); done.push('name'); }
    if (change.description !== undefined) { await this.setMyDescription(change.description); done.push('description'); }
    if (change.shortDescription !== undefined) { await this.setMyShortDescription(change.shortDescription); done.push('short description'); }
    if (change.removePhoto) { await this.removeMyProfilePhoto(); done.push('photo removed'); }
    if (change.photo) { await this.setMyProfilePhoto(change.photo.name, change.photo.bytes); done.push('photo'); }
    return done;
  }

  /** Game messages, quiz polls and g: keyboards. Never a general Bot API escape hatch. */
  async gameCall(owner: number, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.call(method, gameCallPayload(method, params, owner, [this.token, ...this.secrets]));
  }

  /** telegram_call: an allowlisted Bot API call in the owner chat; files upload as multipart (attach://name or a top-level field). */
  async ownerCall(owner: number, method: string, params: Record<string, unknown> = {}, files: { name: string; filename: string; bytes: Uint8Array }[] = []): Promise<unknown> {
    const secrets = [this.token, ...this.secrets], p = telegramCallPayload(method, params, owner, Number(this.token.split(':')[0]), secrets);
    this.refuseHostPanels(owner, method, p);
    if (!files.length) return this.call(method, p);
    if (files.reduce((total, f) => total + f.bytes.byteLength, 0) > OWNER_CALL_FILE_LIMIT) throw new TelegramCallError('Attached files exceed 50 MB per call; send them in separate calls.');
    const form = new FormData(), direct = new Map<string, string>();
    for (const [key, value] of Object.entries(p)) if (typeof value === 'string' && value.startsWith('attach://') && files.some(f => f.name === value.slice(9))) {
      if (RESERVED_FORM_FIELDS.has(key)) throw new TelegramCallError(`${key} cannot be a file.`);
      direct.set(value.slice(9), key); delete p[key];
    }
    for (const [key, value] of Object.entries(p)) form.set(key, typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));
    for (const f of files) {
      const field = direct.get(f.name) ?? f.name;
      // An attachment must never replace the checked reply_markup or the forced owner routing.
      if (!direct.has(f.name) && (field in p || RESERVED_FORM_FIELDS.has(field))) throw new TelegramCallError(`Attachment name "${f.name}" is a Bot API parameter; choose another name and reference it as attach://name.`);
      if (containsSecret(f.bytes, secrets)) throw new TelegramCallError('A file contains a configured secret; upload refused.');
      form.set(field, blobOf(f.bytes), f.filename);
    }
    return this.call(method, form);
  }
  /** Host panels carry the bot's own callback buttons: telegram_call may not copy, forward, edit, pin or delete them,
   * so the text under a real Approve button can never be changed and the button never appears on another message. */
  private refuseHostPanels(owner: number, method: string, p: Record<string, unknown>): void {
    if (!/^(?:copyMessages?|forwardMessages?|editMessage\w*|deleteMessages?|stopPoll|(?:un)?pinChatMessage)$/.test(method)) return;
    // Telegram also accepts message ids as strings and message_ids as a JSON string: Telegram receives the checked numbers only.
    const integer = (value: unknown, field: string): number => {
      const n = typeof value === 'string' && /^\s*\d{1,15}\s*$/.test(value) ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new TelegramCallError(`${field} must be a message ID number.`);
      return n;
    };
    if (p.message_id !== undefined) p.message_id = integer(p.message_id, 'message_id');
    if (p.message_ids !== undefined) {
      let list: unknown = p.message_ids;
      if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = undefined; } }
      if (!Array.isArray(list)) throw new TelegramCallError('message_ids must be an array of message ID numbers.');
      p.message_ids = list.map(id => integer(id, 'message_ids'));
    }
    const ids = [p.message_id as number | undefined, ...(p.message_ids as number[] | undefined ?? [])];
    const panels = new Set((this.timeline?.data.uiMessages ?? []).filter(m => m.chat === owner && m.kind === 'panel').map(m => m.id));
    if (ids.some(id => id !== undefined && panels.has(id))) throw new TelegramCallError('Bot control and approval panels cannot be copied, forwarded, edited, pinned or deleted with telegram_call.');
  }

  async download(fileId: string): Promise<Buffer> {
    const file = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if (!file.file_path || !/^[a-zA-Z0-9_./-]+$/.test(file.file_path) || file.file_path.split('/').includes('..')) throw new Error('Invalid Telegram file path.');
    if ((file.file_size ?? 0) > 20_000_000) throw new Error('Upload exceeds the 20 MB limit.');
    const response = await fetch(`${this.base}/file/bot${this.token}/${file.file_path}`, { dispatcher: this.dispatcher, signal: AbortSignal.timeout(45_000), redirect: 'error' })
      .catch(() => { throw new TelegramError(0); });
    if (!response.ok || !response.body) throw new TelegramError(response.status);
    const reader = response.body.getReader();
    const buffers: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 20_000_000) throw new Error('Upload exceeds the 20 MB limit.');
        buffers.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return Buffer.concat(buffers);
  }
}
