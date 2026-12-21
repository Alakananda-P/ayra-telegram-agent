import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { credentialFile, redact, safeFile } from './safety.js';

const LIMIT = 100;
const pixel = z.int().min(0).max(40_000_000);
const input = z.strictObject({
  kind: z.enum(['printed', 'handwritten', 'checker']), firmId: z.string().regex(/^(?:0[1-9]|1\d|2[0-6])$/).optional(),
  file: z.string().max(512).regex(/^(uploads|output)\/[^:\\\x00-\x1f]+$/), page: z.int().min(1).max(LIMIT).optional(),
  crop: z.strictObject({ left: pixel, top: pixel, width: pixel.min(1), height: pixel.min(1) }).optional(),
  rotation: z.number().min(-360).max(360).optional(), fallback: z.enum(['opus', 'astra']).optional(),
}).refine(u => !credentialFile(u.file) && (!u.fallback || u.crop) && (u.kind === 'checker'
  ? !!u.firmId && /\.(csv|xlsx)$/i.test(u.file) && !u.page && !u.crop && u.rotation === undefined
  : /^uploads\/.*\.(jpe?g|png|webp|pdf)$/i.test(u.file) && Boolean(u.page) === /\.pdf$/i.test(u.file)));
export type OfficeUnit = z.infer<typeof input>;
const recovery = z.strictObject({
  cwd: z.string(), root: z.string(), units: z.array(z.strictObject({
    unit: input, digest: z.string().regex(/^[a-f0-9]{64}$/), state: z.enum(['pending', 'started', 'settled']),
  })).min(1).max(LIMIT),
});
type Recovery = z.infer<typeof recovery>;

async function fingerprint(cwd: string, file: string) {
  const target = await safeFile(cwd, file);
  const info = await lstat(target);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 20 * 1024 * 1024) throw new Error('Invalid office input.');
  return createHash('sha256').update(await readFile(target)).digest('hex');
}

async function describe(cwd: string, units: OfficeUnit[]): Promise<Recovery> {
  const files = new Map<string, string>();
  const root = await realpath(cwd);
  if (!(await lstat(cwd)).isDirectory()) throw new Error('Invalid project directory.');
  for (const { file } of units) if (!files.has(file)) files.set(file, await fingerprint(cwd, file));
  return { cwd: path.resolve(cwd), root, units: units.map(unit => ({ unit, digest: files.get(unit.file)!, state: 'pending' })) };
}

type Outcome = { status: 'completed'; result: string } | { status: 'failed'; error: string };
type Job = {
  id: string; project: string; createdAt: string; status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  total: number; completed: number; failed: number; recovery?: Recovery;
};
type Work = { cwd: string; unit: OfficeUnit; controller?: AbortController; targets: Map<Job, number[]> };
const pending = (job: Job) => job.total - job.completed - job.failed;
const summary = ({ id, createdAt, status, total, completed, failed }: Job) => ({ id, createdAt, status, total, completed, failed });
const keysFor = (job: Job, cwd: string, units: OfficeUnit[]) => units.map(({ kind, file, page, firmId, crop, rotation, fallback }, i) => JSON.stringify([
  job.project, path.resolve(cwd), kind, file, page, firmId, crop && [crop.left, crop.top, crop.width, crop.height], rotation, fallback, job.recovery?.units[i].digest,
]));

export class OfficeJobs {
  private dir: string;
  private jobs = new Map<string, Job>();
  private batches = new Map<Job, string>();
  private work = new Map<string, Work>();
  private active = 0;
  private closing = false;
  private tail = Promise.resolve();

  constructor(dataDir: string, private secrets: string[],
    private worker: (cwd: string, unit: OfficeUnit, signal: AbortSignal) => Promise<string>,
    private notify: (project: string, message: string) => Promise<void>) {
    this.dir = path.join(dataDir, 'office-jobs');
  }

  // Serialize admission and durable transitions, never worker execution or owner delivery.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async save(name: string, value: Job | Outcome) {
    const temp = path.join(this.dir, randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      await rename(temp, path.join(this.dir, name + '.json'));
    } catch {
      await rm(temp, { force: true }).catch(() => {});
      throw new Error('Office job storage unavailable.');
    }
  }

  async init(resolveCwd?: (project: string) => string | undefined | Promise<string | undefined>): Promise<void> {
    await this.serial(() => this.restore(resolveCwd));
  }

  private async restore(resolveCwd?: (project: string) => string | undefined | Promise<string | undefined>) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.dir)).isDirectory()) throw new Error('Office job storage unavailable.');
    const entries = await readdir(this.dir, { withFileTypes: true });
    const files = new Set(entries.filter(e => e.isFile()).map(e => e.name));
    for (const name of files) {
      if (!/^[a-f0-9]{16}\.json$/.test(name)) continue;
      const job: Job = JSON.parse(await readFile(path.join(this.dir, name), 'utf8'));
      if (name !== job.id + '.json' || typeof job.project !== 'string' || !Number.isInteger(job.total) || job.total < 1 || job.total > LIMIT) throw new Error('Invalid office job record.');
      if (this.jobs.has(job.id)) continue;
      if (job.status === 'running' || job.status === 'interrupted') {
        const parsed = recovery.safeParse(job.recovery);
        job.recovery = parsed.success && parsed.data.units.length === job.total ? parsed.data : undefined;
        // A crash can land between a unit checkpoint and the summary rename.
        job.completed = job.failed = 0;
        for (let i = 0; i < job.total; i++) {
          const page = `${job.id}.${i}.json`;
          if (!files.has(page)) {
            if (job.recovery?.units[i].state === 'settled' || entries.some(e => e.name === page)) job.recovery = undefined;
            continue;
          }
          const outcome: Outcome = JSON.parse(await readFile(path.join(this.dir, page), 'utf8'));
          if (outcome.status === 'completed') job.completed++; else job.failed++;
          if (job.recovery) job.recovery.units[i].state = 'settled';
        }
        job.status = pending(job) ? 'interrupted' : job.failed ? 'failed' : 'completed';
        await this.save(job.id, job);
      }
      this.jobs.set(job.id, job);
    }
    if (!resolveCwd) return;
    for (const job of this.jobs.values()) {
      if (job.status !== 'interrupted' || !job.recovery?.units.some(u => u.state === 'pending')) continue;
      try {
        const cwd = await resolveCwd(job.project);
        if (cwd) await this.recover(job, cwd, true);
      } catch { /* Leave unauthorized, changed or over-capacity jobs interrupted. */ }
    }
    setImmediate(() => this.pump());
  }

  async resume(project: string, id: string, cwd: string): Promise<unknown> {
    return this.serial(async () => {
      const job = this.lookup(project, id);
      if (job.status !== 'interrupted') throw new Error('Only interrupted office jobs can be resumed.');
      await this.recover(job, cwd, false);
      setImmediate(() => this.pump());
      return summary(job);
    });
  }

  private async recover(job: Job, cwd: string, automatic: boolean) {
    const saved = job.recovery;
    if (!saved) throw new Error('Office job descriptors unavailable.');
    if (!cwd || path.resolve(cwd) !== saved.cwd || await realpath(cwd).catch(() => undefined) !== saved.root) {
      throw new Error('Office project directory changed.');
    }
    const units = saved.units.map(u => u.unit);
    const current = await describe(cwd, units).catch(() => undefined);
    if (!current || current.root !== saved.root || saved.units.some((u, i) => u.digest !== current.units[i].digest)) {
      throw new Error('Office source changed or unavailable.');
    }
    const indices = saved.units.flatMap(({ state }, i) => state === 'pending' || (!automatic && state === 'started') ? [i] : []);
    await this.enqueue(job, cwd, units, keysFor(job, cwd, units), indices);
  }

  async submit(project: string, cwd: string, units: OfficeUnit[]): Promise<{ id: string }> {
    if (!units.length || units.length > LIMIT) throw new Error(`Office batch limit: 1-${LIMIT} units.`);
    const inputs = structuredClone(units);
    return this.serial(async () => {
      if (this.closing) throw new Error('Office jobs stopping.');
      const id = randomUUID().replaceAll('-', '').slice(0, 16);
      const job: Job = { id, project, createdAt: new Date().toISOString(), status: 'running', total: inputs.length, completed: 0, failed: 0 };
      const parsed = z.array(input).safeParse(inputs);
      // Fileless workers remain usable, but their jobs can never be replayed.
      if (parsed.success) job.recovery = await describe(cwd, parsed.data).catch(() => undefined);
      const keys = keysFor(job, cwd, inputs);
      const batch = JSON.stringify(keys);
      for (const [existing, key] of this.batches) if (key === batch) return { id: existing.id };
      await this.enqueue(job, cwd, inputs, keys, inputs.map((_, i) => i));
      setImmediate(() => this.pump());
      return { id };
    });
  }

  private async enqueue(job: Job, cwd: string, units: OfficeUnit[], keys: string[], selected: number[]) {
    if (this.closing) throw new Error('Office jobs stopping.');
    let count = selected.length;
    for (const task of this.work.values()) for (const indices of task.targets.values()) count += indices.length;
    if (count > LIMIT) throw new Error('Office queue full.');
    // Late subscribers to active work must also be marked before admission.
    if (job.recovery) for (const i of selected) {
      if (this.work.get(keys[i])?.controller) job.recovery.units[i].state = 'started';
    }
    await this.save(job.id, { ...job, status: 'running' });
    job.status = 'running';
    this.jobs.set(job.id, job);
    this.batches.set(job, JSON.stringify(keys));
    for (const i of selected) {
      const key = keys[i];
      const task: Work = this.work.get(key) ?? { cwd, unit: structuredClone(units[i]), targets: new Map() };
      const indices = task.targets.get(job) ?? [];
      indices.push(i);
      task.targets.set(job, indices);
      this.work.set(key, task);
    }
  }

  private pump() {
    for (const [key, task] of this.work) {
      if (this.closing || this.active >= 3) break;
      if (task.controller) continue;
      task.controller = new AbortController();
      this.active++;
      void this.run(key, task, task.controller.signal).finally(() => { this.active--; this.pump(); });
    }
  }

  private async run(key: string, task: Work, signal: AbortSignal) {
    let outcome: Outcome;
    try {
      // Never dispatch a billable request until all shared indices are durably claimed.
      await this.serial(async () => {
        if (this.closing || signal.aborted) return;
        for (const [job, indices] of task.targets) {
          if (!job.recovery) continue;
          const source = job.recovery.units[indices[0]];
          if (await realpath(task.cwd).catch(() => undefined) !== job.recovery.root ||
              await fingerprint(task.cwd, task.unit.file).catch(() => undefined) !== source.digest) {
            throw new Error('Office source changed.');
          }
          for (const i of indices) job.recovery.units[i].state = 'started';
          await this.save(job.id, job);
        }
      });
      if (this.closing || signal.aborted) return;
      const result = await this.worker(task.cwd, task.unit, signal);
      outcome = { status: 'completed', result: redact(result, this.secrets) };
    } catch (error) {
      outcome = { status: 'failed', error: redact(error instanceof Error ? error.message : 'Office unit failed.', this.secrets).slice(0, 500) };
    }
    await this.serial(async () => {
      if (this.work.get(key) !== task) return;
      this.work.delete(key);
      for (const [job, indices] of task.targets) {
        try {
          for (const i of indices) {
            await this.save(`${job.id}.${i}`, outcome);
            if (job.recovery) job.recovery.units[i].state = 'settled';
            job[outcome.status]++;
          }
          if (!pending(job)) job.status = job.failed ? 'failed' : 'completed';
          else if (![...this.work.values()].some(t => t.targets.has(job))) job.status = 'interrupted';
          await this.save(job.id, job);
        } catch {
          job.status = 'interrupted';
          await this.save(job.id, job).catch(() => {});
        }
        if (job.status !== 'running') this.detach(job);
        if (job.status !== 'running' || (job.total - pending(job)) % Math.ceil(job.total / 4) === 0) this.report(job);
      }
    });
  }

  private report(job: Job) {
    const message = `Office job ${job.id} ${job.status}: ${job.total - pending(job)}/${job.total} processed, ${job.failed} failed.`;
    void Promise.resolve().then(() => this.notify(job.project, message)).catch(() => {});
  }

  private detach(job: Job) {
    this.batches.delete(job);
    for (const [key, task] of this.work) {
      if (!task.targets.delete(job) || task.targets.size) continue;
      this.work.delete(key);
      task.controller?.abort();
    }
  }

  private lookup(project: string, id: string) {
    const job = this.jobs.get(id);
    if (!job || job.project !== project) throw new Error('Office job not found.');
    return job;
  }

  async read(project: string, id?: string, index?: number): Promise<unknown> {
    return this.serial(async () => {
      if (id === undefined) return [...this.jobs.values()].filter(j => j.project === project).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(summary);
      const job = this.lookup(project, id);
      if (index === undefined) return summary(job);
      if (!Number.isInteger(index) || index < 0 || index >= job.total) throw new Error('Invalid office unit index.');
      const file = path.join(this.dir, `${id}.${index}.json`);
      try {
        if (!(await lstat(file)).isFile()) throw new Error('Invalid office checkpoint.');
        return { id, index, ...JSON.parse(await readFile(file, 'utf8')) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { id, index, status: job.status === 'running' ? 'pending' : job.status };
      }
    });
  }

  async cancel(project: string, id: string): Promise<unknown> {
    return this.serial(async () => {
      const job = this.lookup(project, id);
      if (job.status === 'running' || job.status === 'interrupted') {
        this.detach(job);
        job.status = 'cancelled';
        await this.save(id, job);
        this.report(job);
      }
      return summary(job);
    });
  }

  async stop(): Promise<void> {
    this.closing = true;
    await this.serial(async () => {
      const saves = [];
      for (const job of this.batches.keys()) {
        this.detach(job);
        job.status = 'interrupted';
        saves.push(this.save(job.id, job));
      }
      await Promise.all(saves);
    });
  }
}
