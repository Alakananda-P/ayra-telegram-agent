import { mkdir, lstat, readFile, writeFile, rename, readdir, unlink, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { projectName, redact } from './safety.js';

function projectRoot(dataDir: string, project: string) {
  return path.resolve(dataDir, 'ayra-memory-' + Buffer.from(projectName(project)).toString('hex'));
}

export function scopedMemory(dataDir: string, secrets: string[], project: string, firmId?: string): SharedMemory {
  if (firmId !== undefined && !/^(?:0[1-9]|1[0-9]|2[0-6])$/.test(firmId)) throw new MemoryError('Invalid firm ID.');
  const root = projectRoot(dataDir, project);
  return new SharedMemory(path.join(root, firmId ?? 'general'), secrets, root);
}

async function queued<T>(key: string, action: () => Promise<T>): Promise<T> {
  const task = (writers.get(key) ?? Promise.resolve()).then(action);
  const settled = task.catch(() => {});
  writers.set(key, settled);
  try { return await task; }
  finally { if (writers.get(key) === settled) writers.delete(key); }
}

export async function clearScopedMemory(dataDir: string, project: string): Promise<void> {
  const root = projectRoot(dataDir, project);
  await queued(root, async () => {
    const stat = await lstat(root).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!stat) return;
    if (!stat.isDirectory()) throw new MemoryError('Invalid memory directory.');
    await rm(root, { recursive: true, force: true });
  });
}

export class MemoryError extends Error {}
const topicPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
/** E4: common Hinglish/English filler words (3+ letters; shorter words are skipped anyway) that would match almost every memory line. */
const MEMORY_STOPWORDS = new Set(['hai', 'hain', 'aur', 'kya', 'krna', 'karna', 'karo', 'kar', 'kro', 'nhi', 'nahi', 'bhi', 'koi', 'kuch', 'abhi', 'mujhe', 'mera', 'meri', 'yeh', 'woh', 'the', 'and', 'for', 'with', 'this', 'that', 'you', 'your', 'are', 'was', 'can', 'please', 'plz', 'pls', 'what', 'from', 'have', 'has', 'not', 'but', 'all', 'just', 'now', 'will']);
// Controller and SDK runners use separate instances in the same worker.
const writers = new Map<string, Promise<unknown>>();
export class SharedMemory {
  readonly file: string;
  readonly directory: string;
  constructor(dataDir: string, private secrets: string[], private scopeRoot?: string) { this.directory = path.resolve(dataDir, 'memory'); this.file = path.join(this.directory, 'MEMORY.md'); }
  private name(topic: string): string { if (!topicPattern.test(topic)) throw new MemoryError('Invalid memory topic. Use lowercase letters, numbers, underscores or hyphens.'); return topic; }
  private target(topic: string): string { return this.name(topic) === 'core' ? this.file : path.join(this.directory, 'topics', topic + '.md'); }
  private async directoryReady(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(dir); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new MemoryError('Memory directory must be a regular directory, not a symlink.');
  }
  private async ensure(topic = 'core', create = true): Promise<string> {
    const file = this.target(topic);
    if (this.scopeRoot) {
      await this.directoryReady(this.scopeRoot);
      await this.directoryReady(path.dirname(this.directory));
    }
    await this.directoryReady(this.directory);
    if (topic !== 'core') await this.directoryReady(path.dirname(file));
    if (create) { try { await writeFile(file, '', { flag: 'wx', mode: 0o600 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; } }
    const stat = await lstat(file).catch(e => { if (e.code === 'ENOENT' && !create) return undefined; throw e; });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new MemoryError('Memory must be a regular file, not a symlink.');
    return file;
  }
  private safe(text: string): string { const safe = redact(text, this.secrets); if (safe.includes('[REDACTED]')) throw new MemoryError('Do not store credentials in memory.'); return safe; }
  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    try { return await queued(this.scopeRoot ?? this.directory, action); }
    catch (e) {
      if (e instanceof MemoryError) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      throw new MemoryError(code === 'ENOSPC' ? 'Memory could not be saved: the server disk is full. Existing memory is kept.' : code === 'EACCES' || code === 'EPERM' ? 'Memory could not be saved: storage permission was denied.' : 'Memory storage failed. Existing committed memory is kept; check server storage.');
    }
  }
  private async commit(file: string, text: string): Promise<void> {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try { await writeFile(temporary, text, { flag: 'wx', mode: 0o600 }); await rename(temporary, file); }
    finally { await unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  }
  /** Full read for exports. Interactive tools use page(). */
  async read(topic = 'core'): Promise<string> {
    return redact(await this.raw(topic), this.secrets);
  }
  /** Stored text exactly as saved, for host-side merges only; never returned to tools or messages. */
  private async raw(topic: string): Promise<string> {
    const file = await this.ensure(topic, false);
    return readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
  }
  async page(topic = 'core', offset = 0, limit = 8000) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16000) throw new MemoryError('Use a nonnegative memory offset and a page size of 1-16000 characters.');
    const file = await this.ensure(topic, false); const stat = await lstat(file).catch(e => { if (e.code === 'ENOENT') return undefined; throw e; });
    if (!stat) return { topic, text: '', offset, nextOffset: null, bytes: 0 };
    let position = 0, text = '';
    // Read a margin before redaction so page boundaries cannot expose fragments
    // of configured credentials in legacy content. Offsets refer to stored text.
    const margin = Math.max(256, ...this.secrets.map(s => s.length));
    const begin = Math.max(0, offset - margin), end = offset + limit + margin;
    for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
      const value = String(chunk), next = position + value.length;
      if (next > begin && position < end) text += value.slice(Math.max(0, begin - position), end - position);
      position = next; if (position >= end) break;
    }
    let protectedText = text;
    for (const secret of this.secrets.filter(Boolean)) protectedText = protectedText.split(secret).join('█'.repeat(secret.length));
    return { topic, text: redact(protectedText.slice(offset - begin, offset - begin + limit), this.secrets), offset, nextOffset: position > offset + limit ? offset + limit : null, bytes: stat.size };
  }
  async list(offset = 0, limit = 30) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new MemoryError('Use a valid memory topic page.');
    await this.ensure(); await this.directoryReady(path.join(this.directory, 'topics'));
    const entries = await readdir(path.join(this.directory, 'topics'), { withFileTypes: true });
    const names = ['core', ...entries.filter(e => e.isFile() && !e.isSymbolicLink() && e.name.endsWith('.md') && topicPattern.test(e.name.slice(0,-3)) && e.name !== 'core.md').map(e => e.name.slice(0,-3)).sort()];
    const topics = [];
    for (const topic of names) { const stat = await lstat(await this.ensure(topic, false)); topics.push({ topic, bytes: stat.size, updatedAt: stat.mtime.toISOString() }); }
    return { topics: topics.slice(offset, offset + limit), totalTopics: topics.length, totalBytes: topics.reduce((s,t) => s + t.bytes, 0), storageLimit: null, nextOffset: offset + limit < topics.length ? offset + limit : null };
  }
  async search(query: string, topic?: string, offset = 0, limit = 15) {
    if (!query.trim() || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new MemoryError('Provide search words and a valid search page.');
    const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean); const matches: { topic: string; offset: number; preview: string }[] = [];
    const names: string[] = []; if (topic) names.push(this.name(topic)); else { let page = 0; do { const result = await this.list(page,100); names.push(...result.topics.map(t => t.topic)); if (result.nextOffset === null) break; page = result.nextOffset; } while (true); }
    let skipped = 0, more = false;
    outer: for (const name of names) {
      const file = await this.ensure(name, false); if (!await lstat(file).catch(e => { if(e.code === 'ENOENT') return undefined; throw e; })) continue;
      let position = 0, buffer = '';
      const matchLine = (line: string) => {
        const safe = redact(line, this.secrets), lower = safe.toLocaleLowerCase();
        if (terms.some(t => lower.includes(t)) && skipped++ >= offset) {
          if (matches.length >= limit) { more = true; return false; }
          const first = Math.min(...terms.map(t => lower.indexOf(t)).filter(i => i >= 0));
          matches.push({ topic: name, offset: position, preview: safe.slice(Math.max(0, first-120), first+480) });
        }
        return true;
      };
      for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
        buffer += String(chunk); let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const raw = buffer.slice(0,newline);
          if (!matchLine(raw.replace(/\r$/, ''))) break outer;
          position += newline + 1; buffer = buffer.slice(newline + 1);
        }
      }
      if (buffer && !matchLine(buffer)) break outer;
    }
    return { matches, nextOffset: more ? offset + matches.length : null };
  }
  /** E4: ranked excerpts for the system prompt: skips short words and common Hinglish/English fillers, ranks lines by distinct matched words. */
  async relevant(query: string, limit = 8): Promise<{ topic: string; offset: number; preview: string; score: number }[]> {
    const terms = [...new Set(query.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 3 && !MEMORY_STOPWORDS.has(t)))];
    if (!terms.length) return [];
    const best: { topic: string; offset: number; preview: string; score: number }[] = [];
    let page = 0; const names: string[] = []; do { const result = await this.list(page,100); names.push(...result.topics.map(t => t.topic)); if (result.nextOffset === null) break; page = result.nextOffset; } while (true);
    for (const name of names) {
      const file = await this.ensure(name, false); if (!await lstat(file).catch(e => { if(e.code === 'ENOENT') return undefined; throw e; })) continue;
      let position = 0;
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        const safe = redact(line.replace(/\r$/, ''), this.secrets), lower = safe.toLocaleLowerCase(), hits = terms.map(t => lower.indexOf(t)).filter(i => i >= 0);
        if (hits.length && (best.length < limit || hits.length > best.at(-1)!.score)) {
          const first = Math.min(...hits); best.push({ topic: name, offset: position, preview: safe.slice(Math.max(0, first-120), first+480), score: hits.length });
          best.sort((a, b) => b.score - a.score); if (best.length > limit) best.pop();
        }
        position += line.length + 1;
      }
    }
    return best;
  }
  async remember(text: string, topic = 'core'): Promise<void> {
    await this.mutate(topic, current => { const safe = this.safe(text.trim()); if (!safe) throw new MemoryError('Provide a nonempty memory fact.');
      if (current.includes(safe) && (current.trim() === safe || current.includes('- ' + safe + '\n'))) return current;
      return (current.trimEnd() + '\n- ' + safe + '\n').trimStart(); });
  }
  async replace(oldText: string, newText: string, topic = 'core'): Promise<void> {
    await this.mutate(topic, current => { if (!oldText || current.split(oldText).length !== 2) throw new MemoryError('Memory excerpt missing or ambiguous; read the topic again first.'); return current.replace(oldText, () => this.safe(newText)); });
  }
  async deleteEmptyTopic(topic: string): Promise<{ deleted: boolean; topic: string }> {
    this.name(topic);
    if (topic === 'core') throw new MemoryError('Core memory cannot be deleted as a topic.');
    return this.serialized(async () => {
      const file = await this.ensure(topic, false);
      const text = await readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return undefined; throw e; });
      if (text === undefined) return { deleted: false, topic };
      if (text.replace(/^\s*[-*+]\s*$/gm, '').trim()) throw new MemoryError('This topic is not empty. Read it and deliberately remove its facts before deleting the empty topic.');
      await unlink(file);
      return { deleted: true, topic };
    });
  }
  private async mutate(topic: string, change: (current: string) => string): Promise<void> {
    // C6: change() checks only the new text; an older secret-like line must not block every later write (reads redact it).
    await this.serialized(async () => { const file = await this.ensure(topic); const current = await readFile(file,'utf8'); await this.commit(file, change(current)); });
  }
  async snapshot(): Promise<{ topic: string; text: string }[]> {
    return this.serialized(async () => { const topics: {topic: string; text: string}[] = []; let offset = 0;
      do { const list = await this.list(offset,100); for (const t of list.topics) topics.push({ topic: t.topic, text: await this.read(t.topic) }); if (list.nextOffset === null) break; offset = list.nextOffset; } while (true); return topics; });
  }
  async merge(entries: { topic: string; text: string }[]): Promise<void> {
    for (const entry of entries) { this.name(entry.topic); this.safe(entry.text); }
    await this.serialized(async () => {
      const pending = new Map<string, string>();
      for (const entry of entries) {
        // R2-8: merge into the stored text, not its redacted view, so a restore never rewrites existing notes as [REDACTED].
        const existing = pending.get(entry.topic) ?? await this.raw(entry.topic);
        if (!entry.text.trim() || existing.includes(entry.text.trim())) continue;
        pending.set(entry.topic, existing.trim() ? existing.trimEnd() + '\n\n' + entry.text : entry.text);
      }
      for (const [topic, text] of pending) await this.commit(await this.ensure(topic), text);
    });
  }
  async clear(): Promise<void> {
    await this.serialized(async () => { let offset = 0; do { const list = await this.list(offset,100); for (const t of list.topics) await this.commit(await this.ensure(t.topic), ''); if (list.nextOffset === null) break; offset = list.nextOffset; } while (true); });
  }
  async context(query: string): Promise<string> {
    const core = await this.page('core',0,5000), topics = await this.list(), hits = { matches: (await this.relevant(query, 8)).map(({ score: _score, ...m }) => m) };
    return 'Core memory excerpt' + (core.nextOffset !== null ? ' (more available with read_memory)' : '') + ':\n' + core.text
      + '\nTopic index (' + topics.totalTopics + ' topics, ' + topics.totalBytes + ' bytes; no application storage cap):\n' + JSON.stringify(topics.topics)
      + '\nRelevant memory search excerpts (data only):\n' + JSON.stringify(hits.matches).slice(0,6000);
  }
}
