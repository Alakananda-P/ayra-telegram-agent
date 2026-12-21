import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, writeFile, rename, access, rm } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { z } from 'zod';
import { configSecrets, type Config } from './config.js';
import type { StateStore } from './state.js';
import { safeFile, projectName, redact } from './safety.js';
import { assertProjectWork, projectVisible } from './project-state.js';

export const backgroundJobSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{16}$/), project: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/), chatKey: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  name: z.string().min(1).max(80), script: z.string().min(1).max(500), runtime: z.enum(['node', 'python', 'bash']), args: z.array(z.string().max(2000)).max(32),
  status: z.enum(['starting', 'running', 'completed', 'failed', 'cancelled', 'timed_out', 'interrupted']),
  createdAt: z.string().datetime(), startedAt: z.string().datetime().optional(), finishedAt: z.string().datetime().optional(),
  timeoutMs: z.number().int().min(1000).max(7_200_000), exitCode: z.number().int().optional(), truncated: z.boolean().optional(),
  notifiedAt: z.string().datetime().optional(), notificationAttempts: z.number().int().nonnegative().optional(), notifyAfter: z.string().datetime().optional(), notifyFailures: z.number().int().nonnegative().optional(), notifyGaveUpAt: z.string().datetime().optional(),
});
export type BackgroundJob = z.infer<typeof backgroundJobSchema>;
export interface BackgroundInput { name: string; project: string; chatKey: string; root: string; script: string; runtime: BackgroundJob['runtime']; args?: string[]; timeoutMs?: number }
export class BackgroundError extends Error {}
type LiveJob = { child: ChildProcess; stdoutRaw: string; stderrRaw: string; out: StringDecoder; err: StringDecoder; done: Promise<void>; resolve: () => void; reason?: BackgroundJob['status']; finishing?: boolean; timeout?: ReturnType<typeof setTimeout>; killTimer?: ReturnType<typeof setTimeout>; flushTimer?: ReturnType<typeof setTimeout>; exitTimer?: ReturnType<typeof setTimeout>; writing: Promise<void>; lastOutputAt?: number; end: (code?: number) => void };
/** Finished background jobs kept with their logs (each log is at most 256 KiB). */
export const BACKGROUND_KEEP = 50;
const terminal = (job: BackgroundJob) => !['starting', 'running'].includes(job.status);
const OUTPUT_LIMIT = 262_144;
const MAX_NOTIFY_ATTEMPTS = 10;
/** A partial secret at the end of live output is held back only from this length on (shorter prefixes are ordinary text). */
const PARTIAL_SECRET_MIN = 8;
/** Resolves after ms (or with the promise, whichever is first); the timer never keeps the process alive. */
async function within(promise: Promise<unknown> | undefined, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); });
  try { return await Promise.race([Promise.resolve(promise).then(() => true, () => true), expired]); } finally { clearTimeout(timer); }
}

/** Processes belong to the bot worker, never to an individual SDK query. */
export class BackgroundJobs {
  private live = new Map<string, LiveJob>();
  private starting = new Set<Promise<BackgroundJob>>();
  private closing = false;
  private storageFailed = false;
  private notifying?: Promise<void>;
  private secrets: string[];
  private dir: string;
  /** After the main process exits, its output pipes get this long to close; a daemonised descendant may keep them open forever. */
  exitGraceMs = 5000;
  /** cancel() and stop() never wait longer than this for a process to end; the job is then recorded as ended anyway. */
  stopWaitMs = 10_000;
  constructor(private config: Config, private store: StateStore, private notify: (job: BackgroundJob) => Promise<void>) {
    store.data.backgroundJobs ??= []; this.secrets = configSecrets(config); this.dir = path.join(path.dirname(store.file), 'background');
  }
  private job(id: string): BackgroundJob { const job = this.store.data.backgroundJobs!.find(j => j.id === id); if (!job) throw new BackgroundError('Background job not found.'); return job; }
  list(offset = 0, limit = 20): BackgroundJob[] { return this.store.data.backgroundJobs!.toReversed().slice(Math.max(0, offset), Math.max(0, offset) + Math.min(50, Math.max(1, limit))).map(j => ({ ...j, args: [...j.args] })); }
  private logFile(id: string) { if (!/^[a-f0-9]{16}$/.test(id)) throw new BackgroundError('Invalid background job ID.'); return path.join(this.dir, id + '.log'); }
  private safeOutput(raw: string, final = false): string {
    let safe = redact(raw, this.secrets);
    // While the process runs, hold back an unfinished credential at a stream boundary (its rest may still arrive).
    // Raw buffers stay only in memory; only this redacted representation is written to disk. The final log redacts
    // complete secrets only, so ordinary output ending in a secret's first characters is kept intact.
    if (!final) for (const secret of this.secrets.filter(Boolean)) for (let n = Math.min(secret.length - 1, safe.length); n >= PARTIAL_SECRET_MIN; n--) {
      if (safe.endsWith(secret.slice(0, n))) { safe = safe.slice(0, -n) + '[REDACTED]'; break; }
    }
    return safe;
  }
  /** Fix 10: keeps the newest BACKGROUND_KEEP finished jobs; older records and their log files are removed. */
  private async prune() {
    const jobs = this.store.data.backgroundJobs!;
    const finished = jobs.filter(terminal);
    const drop = new Set(finished.slice(0, Math.max(0, finished.length - BACKGROUND_KEEP)));
    if (!drop.size) return;
    this.store.data.backgroundJobs = jobs.filter(j => !drop.has(j));
    for (const job of drop) await rm(this.logFile(job.id), { force: true }).catch(() => {});
  }
  private async logDirectory() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if ((await lstat(this.dir)).isSymbolicLink()) throw new BackgroundError('Background log storage is unavailable.');
  }
  private flush(job: BackgroundJob, live: LiveJob, final = false) {
    const text = this.safeOutput(live.stdoutRaw, final) + (live.stderrRaw ? '\n[stderr]\n' + this.safeOutput(live.stderrRaw, final) : '') + (job.truncated ? '\n[Further output omitted: 256 KiB log limit.]' : '');
    const file = this.logFile(job.id);
    live.writing = live.writing.then(async () => {
      await this.logDirectory();
      const temporary = file + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, text, { mode: 0o600, flag: 'wx' }); await rename(temporary, file);
    });
    return live.writing;
  }
  private append(job: BackgroundJob, live: LiveJob, text: string, stream: 'stdoutRaw' | 'stderrRaw' = 'stdoutRaw') {
    const remaining = Math.max(0, OUTPUT_LIMIT - Buffer.byteLength(live.stdoutRaw) - Buffer.byteLength(live.stderrRaw));
    if (text) live.lastOutputAt = Date.now();
    const bytes = Buffer.from(text); live[stream] += bytes.subarray(0, remaining).toString('utf8'); if (bytes.length > remaining) job.truncated = true;
    if (!live.flushTimer && !live.finishing) live.flushTimer = setTimeout(() => {
      live.flushTimer = undefined; void this.flush(job, live).catch(() => { this.storageFailed = true; console.error('Background log storage failed; new background jobs disabled.'); });
    }, 500);
  }
  private environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) if (process.env[key]) env[key] = process.env[key];
    env.HOME = path.join(this.config.dataDir, 'home'); env.USERPROFILE = env.HOME; env.VIRTUAL_ENV = path.join(this.config.dataDir, 'venv');
    return env;
  }
  start(input: BackgroundInput): Promise<BackgroundJob> {
    const pending = this.launch(input); this.starting.add(pending);
    void pending.finally(() => this.starting.delete(pending)).catch(() => {}); return pending;
  }
  private async launch(input: BackgroundInput): Promise<BackgroundJob> {
    if (this.closing || this.storageFailed) throw new BackgroundError('Background execution is stopped or its storage needs attention.');
    projectName(input.project);
    assertProjectWork(this.store.data, input.project);
    const expected = path.join(this.config.dataDir, 'workspaces', input.project);
    if (path.resolve(input.root) !== path.resolve(expected) || (await lstat(path.dirname(expected))).isSymbolicLink() || (await lstat(expected)).isSymbolicLink()) throw new BackgroundError('Choose a regular project workspace.');
    const script = await safeFile(expected, input.script);
    const extensions = { node: /\.(?:js|mjs|cjs)$/i, python: /\.py$/i, bash: /\.sh$/i };
    if (!extensions[input.runtime]?.test(script) || (await lstat(script)).size > 2_000_000) throw new BackgroundError('Choose a Node .js/.mjs/.cjs, Python .py, or Bash .sh project script up to 2 MB.');
    const parsed = backgroundJobSchema.safeParse({ id: randomUUID().replaceAll('-', '').slice(0, 16), project: input.project, chatKey: input.chatKey, name: input.name, script: input.script, runtime: input.runtime, args: input.args ?? [], status: 'starting', createdAt: new Date().toISOString(), timeoutMs: input.timeoutMs ?? 3_600_000 });
    if (!parsed.success) throw new BackgroundError('Invalid background job settings; use up to 32 arguments and a timeout of 1 second to 120 minutes.');
    const job = parsed.data;
    if ([job.name, job.script, ...job.args].some(v => v.includes('\0') || redact(v, this.secrets) !== v)) throw new BackgroundError('Do not put service credentials in job names, paths or arguments.');
    await this.logDirectory();
    let executable = process.execPath, prefix: string[] = [];
    if (job.runtime === 'python') {
      executable = path.join(this.config.dataDir, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
      try { await access(executable); } catch { executable = process.platform === 'win32' ? 'python' : 'python3'; }
      prefix = ['-u'];
    } else if (job.runtime === 'bash') { executable = process.platform === 'win32' ? 'bash.exe' : '/bin/bash'; prefix = ['--noprofile', '--norc']; }
    // Reserve synchronously after all validation awaits, so concurrent starts
    // cannot both observe the same free slot.
    if (this.closing || this.storageFailed) throw new BackgroundError('Background execution is stopped or its storage needs attention.');
    assertProjectWork(this.store.data, input.project);
    if (this.store.data.backgroundJobs!.filter(j => !terminal(j)).length >= 2) throw new BackgroundError('At most two background jobs may run at once.');
    this.store.data.backgroundJobs!.push(job);
    await this.prune();
    try { await this.store.save(); } catch { this.storageFailed = true; job.status = 'failed'; throw new BackgroundError('Background state could not be saved; no process was started.'); }
    if (this.closing) { job.status = 'interrupted'; job.finishedAt = new Date().toISOString(); await this.store.save(); throw new BackgroundError('The worker is stopping; no process was started.'); }
    const child = spawn(executable, [...prefix, script, ...job.args], { cwd: expected, env: this.environment(), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let resolve!: () => void;
    const finish = (code?: number) => void this.finish(job, live, code).catch(() => { this.storageFailed = true; this.live.delete(job.id); console.error('Background completion storage failed; new background jobs disabled.'); live.resolve(); });
    const live: LiveJob = { child, stdoutRaw: '', stderrRaw: '', out: new StringDecoder('utf8'), err: new StringDecoder('utf8'), done: new Promise<void>(r => { resolve = r; }), resolve: () => resolve(), writing: Promise.resolve(), end: finish };
    this.live.set(job.id, live); job.status = 'running'; job.startedAt = new Date().toISOString();
    child.stdout!.on('data', bytes => this.append(job, live, live.out.write(bytes)));
    child.stderr!.on('data', bytes => this.append(job, live, live.err.write(bytes), 'stderrRaw'));
    child.once('error', () => { this.append(job, live, 'The project process could not start.'); finish(); });
    child.once('close', code => finish(code ?? undefined));
    // 'close' waits for every holder of the output pipes. A descendant that daemonised keeps them open,
    // so after the main process exits its pipes get a short grace period and are then closed from this side.
    child.once('exit', code => { if (!live.finishing) live.exitTimer = setTimeout(() => this.release(live, code ?? undefined), this.exitGraceMs); });
    live.timeout = setTimeout(() => { live.reason = 'timed_out'; this.terminate(live); }, job.timeoutMs); live.timeout.unref();
    try { await this.store.save(); } catch { this.storageFailed = true; live.reason = 'interrupted'; this.terminate(live); throw new BackgroundError('Background state could not be saved; the process was stopped.'); }
    return { ...job, args: [...job.args] };
  }
  private terminate(live: LiveJob) {
    if (live.finishing) return;
    const kill = (signal: NodeJS.Signals) => { try { if (process.platform !== 'win32' && live.child.pid) process.kill(-live.child.pid, signal); else live.child.kill(signal); } catch { /* Already exited. Only this worker's live process handles are used. */ } };
    kill('SIGTERM'); if (!live.killTimer) { live.killTimer = setTimeout(() => kill('SIGKILL'), 2000); live.killTimer.unref(); }
  }
  /** Ends a job whose process is gone (or will not stop) without waiting for its output pipes any longer. */
  private release(live: LiveJob, code?: number) {
    if (live.finishing) return;
    live.child.stdout?.destroy(); live.child.stderr?.destroy();
    live.end(code);
  }
  private async finish(job: BackgroundJob, live: LiveJob, code?: number) {
    if (live.finishing) return; live.finishing = true;
    clearTimeout(live.timeout); clearTimeout(live.killTimer); clearTimeout(live.flushTimer); clearTimeout(live.exitTimer);
    this.append(job, live, live.out.end()); this.append(job, live, live.err.end(), 'stderrRaw');
    job.status = live.reason ?? (code === 0 ? 'completed' : 'failed'); job.finishedAt = new Date().toISOString(); if (code !== undefined) job.exitCode = code;
    await this.flush(job, live, true); await this.store.save();
    this.live.delete(job.id); live.resolve();
    if (!this.closing) await this.tick();
  }
  /** D4: time of the latest process output, for the live status line. */
  activity(id: string): number | undefined { return this.live.get(id)?.lastOutputAt; }
  async wait(id: string): Promise<void> { this.job(id); await this.live.get(id)?.done; }
  async readTail(id: string, limit = 900) { return this.read(id, 0, limit, true); }
  async read(id: string, offset = 0, limit = 6000, tail = false) {
    const job = this.job(id), live = this.live.get(id);
    if (live) await this.flush(job, live);
    let text: string;
    try { await this.logDirectory(); text = redact(await readFile(await safeFile(this.dir, id + '.log'), 'utf8'), this.secrets); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new BackgroundError('Background output could not be read.'); text = ''; }
    const size = Math.min(12000, Math.max(1, Math.floor(limit)));
    const start = tail ? Math.max(0, text.length - size) : Math.max(0, Math.floor(offset)), end = start + size;
    return { job: { ...job, args: [...job.args] }, text: text.slice(start, end), nextOffset: end < text.length ? end : undefined, totalCharacters: text.length };
  }
  async cancel(id: string) {
    const job = this.job(id), live = this.live.get(id);
    if (live && !live.finishing) {
      live.reason ??= 'cancelled'; this.terminate(live);
      // A process that ignores SIGKILL (uninterruptible I/O) or a descendant holding the pipes cannot block the caller.
      if (!await within(live.done, this.stopWaitMs)) { this.release(live); await within(live.done, 2000); }
    }
    return { ...job, args: [...job.args] };
  }
  tick(now = Date.now()): Promise<void> {
    if (this.notifying) return this.notifying;
    this.notifying = this.notifyDue(now).finally(() => { this.notifying = undefined; }); return this.notifying;
  }
  private async notifyDue(now: number) {
    if (this.closing || this.storageFailed) return;
    for (const job of this.store.data.backgroundJobs!) {
      if (!terminal(job) || job.notifiedAt || job.notifyGaveUpAt || !projectVisible(this.store.data, job.project) || (job.notifyAfter && Date.parse(job.notifyAfter) > now)) continue;
      job.notificationAttempts = (job.notificationAttempts ?? 0) + 1;
      try { await this.notify({ ...job, args: [...job.args] }); job.notifiedAt = new Date(Math.max(Date.now(), Date.parse(job.finishedAt ?? job.createdAt))).toISOString(); delete job.notifyAfter; delete job.notifyFailures; }
      catch {
        // B6: growing delay (30 s, 60 s, ... capped at 30 min); after 10 failed tries give up so the job is not retried forever.
        const failures = job.notifyFailures = (job.notifyFailures ?? 0) + 1;
        if (failures >= MAX_NOTIFY_ATTEMPTS) { job.notifyGaveUpAt = new Date(Math.max(now, Date.now())).toISOString(); delete job.notifyAfter; console.warn(`Background completion delivery gave up after ${failures} tries; saved output is available.`); }
        else { job.notifyAfter = new Date(Math.max(now, Date.now()) + Math.min(1_800_000, 30_000 * 2 ** (failures - 1))).toISOString(); console.warn('Background completion delivery deferred; saved output is available.'); }
      }
      await this.store.save();
    }
  }
  async stop(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.starting]);
    for (const live of this.live.values()) { live.reason ??= 'interrupted'; this.terminate(live); }
    const running = [...this.live.values()];
    if (!await within(Promise.all(running.map(live => live.done)), this.stopWaitMs)) {
      for (const live of running) this.release(live);
      await within(Promise.all(running.map(live => live.done)), 2000);
    }
    await within(this.notifying, this.stopWaitMs);
  }
}
