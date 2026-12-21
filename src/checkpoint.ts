import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toUSVString } from 'node:util';
import { z } from 'zod';
import { redact } from './safety.js';

const warning = 'Incomplete checkpoint — not import-ready';
const limit = 9000;
const entry = z.object({ at: z.iso.datetime(), text: z.string().max(limit) });
const snapshot = z.object({
  status: z.literal(warning), sections: z.array(entry).max(32), draft: entry.optional(), progress: z.array(entry).max(5)
});
type Snapshot = z.infer<typeof snapshot>;
const pending = new Map<string, Promise<void>>();

function bounded(text: string, size: number): string {
  if (text.length <= size) return text;
  const marker = '\n[truncated]\n';
  const start = Math.floor(size / 2);
  return toUSVString(text.slice(0, start) + marker + text.slice(start + marker.length - size));
}

function trimSections(state: Snapshot): void {
  while (state.sections.length > 32 || state.sections.reduce((n, s) => n + s.text.length, 0) > limit) {
    state.sections.shift();
  }
}

export class TaskCheckpoint {
  private readonly file: string;

  constructor(dataDir: string, project: string, taskId: string, private readonly secrets: string[]) {
    const key = createHash('sha256').update(JSON.stringify([project, taskId])).digest('hex');
    this.file = path.resolve(dataDir, 'bot', 'checkpoints', key + '.json');
  }

  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = (pending.get(this.file) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => {}, () => {});
    pending.set(this.file, tail);
    try { return await result; }
    finally { if (pending.get(this.file) === tail) pending.delete(this.file); }
  }

  private async checkPath(create: boolean): Promise<boolean> {
    const dir = path.dirname(this.file);
    try {
      for (const folder of [path.dirname(dir), dir]) {
        if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
        if (!(await lstat(folder)).isDirectory()) throw new Error('Unsafe checkpoint directory');
      }
      const info = await lstat(this.file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) throw new Error('Unsafe checkpoint file');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async load(create: boolean): Promise<Snapshot> {
    if (!await this.checkPath(create)) return { status: warning, sections: [], progress: [] };
    const state = snapshot.parse(JSON.parse(await readFile(this.file, 'utf8')));
    for (const item of state.sections) item.text = bounded(redact(item.text, this.secrets), limit);
    trimSections(state);
    if (state.draft) state.draft.text = bounded(redact(state.draft.text, this.secrets), limit);
    for (const p of state.progress) p.text = bounded(redact(p.text, this.secrets), 320);
    return state;
  }

  async save(kind: 'progress' | 'interim' | 'draft' | 'note', text: string): Promise<void> {
    if (!text.trim()) return;
    const value = bounded(redact(text, this.secrets).trim(), kind === 'progress' ? 320 : limit);
    return this.serial(async () => {
      const state = await this.load(true);
      const item = { at: new Date().toISOString(), text: value };
      if (kind === 'progress') {
        state.progress = [...state.progress.filter(p => p.text !== value), item].slice(-5);
      } else if (kind === 'draft') {
        state.draft = state.sections.some(s => s.text === value) ? undefined : item;
      } else {
        if (state.draft && value.startsWith(state.draft.text)) delete state.draft;
        if (!state.sections.some(s => s.text === value)) state.sections.push(item);
        trimSections(state);
      }
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true });
        await rename(temporary, this.file);
      } finally { await rm(temporary, { force: true }); }
    });
  }

  async read(): Promise<string | undefined> {
    return this.serial(async () => {
      const state = await this.load(false);
      const parts = state.sections.map(s => `Section (${s.at}):\n${s.text}`);
      if (state.draft) parts.push(`Draft (${state.draft.at}):\n${state.draft.text}`);
      for (const p of state.progress) parts.push(`Progress (${p.at}): ${p.text}`);
      return parts.length ? [warning, ...parts].join('\n\n') : undefined;
    });
  }

  async clear(): Promise<void> {
    return this.serial(async () => {
      if (await this.checkPath(false)) await rm(this.file, { force: true });
    });
  }
}
