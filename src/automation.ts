import { randomUUID } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import type { StateStore } from './state.js';
import type { AgentSettings } from './settings.js';
import { projectName, redact } from './safety.js';
import { assertProjectWork, projectAcceptsWork } from './project-state.js';
import type { ApiRetry } from './api-pause.js';

export interface TelegramMessageContext { beforeMessageId?: number; replyToMessageId?: number }

export interface SteerRecord { messageContext?: TelegramMessageContext; id: string; text: string; displayText: string; voiceInput?: string; attachedFiles?: string[]; status: 'preparing' | 'sent' | 'answered' | 'failed'; archived?: boolean }

export interface Task {
  failureKind?: 'safety_refusal' | 'timeout' | 'owner_cancelled' | 'shutdown' | 'worker_restart' | 'api_failure' | 'sdk_error' | 'storage_failure' | 'transcription_failed';
  messageContext?: TelegramMessageContext;
  id: string; kind: 'agent' | 'reminder' | 'backup'; project: string; chatKey: string; prompt: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string; startedAt?: string; finishedAt?: string; scheduleId?: string; occurrence?: string;
  interactive?: boolean; settings?: AgentSettings; displayPrompt?: string;
  /** W47-06: this task is the one automatic retry of a task that failed on a busy API. */
  autoRetry?: boolean;
  voiceInput?: string; attachedFiles?: string[];
  steers?: SteerRecord[];
  deadlineAt?: string; handoffFrom?: string;
  /** Started with /plan: the SDK begins in plan mode and the owner approves the plan. */
  planMode?: boolean;
  /** W48-09: failed on a Claude API problem and saved (queued in place) for an automatic re-run. */
  apiRetry?: ApiRetry;
  /** Finding 4: the owner's Retry made this copy (optional field; older versions ignore it). */
  retriedAs?: string;
}
export interface Schedule {
  id: string; name: string; kind: Task['kind']; prompt: string; project: string; timezone: string;
  at?: string; cron?: string; intervalMinutes?: number; nextRun: string; enabled: boolean;
  lastRun?: string; lastStatus?: Task['status'];
  /** B5: occurrences skipped because the previous run was still queued or running. */
  skippedRuns?: number; lastSkipped?: string;
  /** Finding 14: the owner was told about the current skip streak; cleared when a run is queued again. */
  skipNoticed?: boolean;
}
export interface ScheduleInput { name: string; kind: Task['kind']; prompt: string; project: string; timezone?: string; at?: string; cron?: string; intervalMinutes?: number }
export interface Upload { id: string; project: string; chatKey: string; path: string; name: string; photo: boolean; mediaType?: 'video' | 'animation' | 'audio' | 'voice'; receivedAt: string; batchId: string }
export interface Batch { id: string; project: string; chatKey: string; uploadIds: string[]; prompt?: string; groupId?: string; manual?: boolean; status: 'collecting' | 'queued' | 'discarded'; updatedAt: string }

export function clockInfo(timezone = 'Asia/Kolkata', now = new Date()) {
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'full', timeStyle: 'long' }).format(now);
  return { utc: now.toISOString(), timezone, local };
}
function next(s: Pick<Schedule, 'cron' | 'intervalMinutes' | 'at' | 'timezone'>, now: Date): string {
  clockInfo(s.timezone, now);
  if (s.cron) return CronExpressionParser.parse(s.cron, { tz: s.timezone, currentDate: now }).next().toISOString()!;
  if (s.intervalMinutes) return new Date(+now + s.intervalMinutes * 60000).toISOString();
  if (!s.at || !/(Z|[+-]\d\d:\d\d)$/.test(s.at) || !Number.isFinite(Date.parse(s.at))) throw new Error('Use an ISO date/time with its UTC offset.');
  return new Date(s.at).toISOString();
}
/** Finding 4: Retry was refused because a retry copy already exists. */
export class RetryExistsError extends Error {}
export class Automation {
  /** B5 / finding 14: told once per skip streak of a schedule (short owner notice); later skips are only counted. */
  onSkip?: (schedule: Schedule, occurrence: string) => Promise<void> | void;
  constructor(readonly store: StateStore) { store.data.tasks ??= []; store.data.schedules ??= []; }
  taskView(query: { offset?: number; limit?: number; project?: string; status?: Task['status']; include_summary?: boolean } = {}, secrets: string[] = []) {
    const offset = query.offset ?? 0, limit = query.limit ?? 20;
    const records = this.store.data.tasks!.filter(t => (!query.project || t.project === query.project) && (!query.status || t.status === query.status)).toReversed();
    return { paused: !!this.store.data.queuePaused, total: records.length, offset, nextOffset: offset + limit < records.length ? offset + limit : null,
      tasks: records.slice(offset, offset + limit).map(t => ({ id: t.id, kind: t.kind, project: t.project, chatKey: t.chatKey, status: t.status, createdAt: t.createdAt,
        startedAt: t.startedAt, finishedAt: t.finishedAt, failureKind: t.failureKind,
        ...(query.include_summary ? { summary: redact(t.displayPrompt ?? t.prompt, secrets).replace(/\s+/g, ' ').slice(0, 180) } : {}) })) };
  }
  scheduleView(offset = 0, limit = 20, secrets: string[] = []) {
    const records = this.store.data.schedules!;
    return { total: records.length, offset, nextOffset: offset + limit < records.length ? offset + limit : null,
      schedules: records.slice(offset, offset + limit).map(s => ({ id: s.id, name: redact(s.name, secrets), project: s.project, kind: s.kind,
        prompt: redact(s.prompt, secrets).slice(0, 500), promptTruncated: redact(s.prompt, secrets).length > 500,
        enabled: s.enabled, timezone: s.timezone, at: s.at, cron: s.cron, intervalMinutes: s.intervalMinutes, nextRun: s.nextRun, lastRun: s.lastRun, lastStatus: s.lastStatus, skippedRuns: s.skippedRuns })) };
  }
  private insert(input: Omit<Task, 'id' | 'status' | 'createdAt'>): Task {
    projectName(input.project);
    assertProjectWork(this.store.data, input.project);
    if (!input.prompt.trim() || input.prompt.length > 30000) throw new Error('Task must contain 1-30000 characters.');
    if (input.occurrence) {
      const existing = this.store.data.tasks!.find(t => t.scheduleId === input.scheduleId && t.occurrence === input.occurrence);
      if (existing) return existing;
    }
    const task: Task = { ...input, id: randomUUID().slice(0, 8), status: 'queued', createdAt: new Date().toISOString() };
    this.store.data.tasks!.push(task);
    return task;
  }
  async enqueue(input: Omit<Task, 'id' | 'status' | 'createdAt'>): Promise<Task> {
    const before = this.store.data.tasks!.length, task = this.insert(input);
    // A new task that was not saved must not stay in memory and run on the next tick.
    try { await this.store.save(); } catch (error) { if (this.store.data.tasks!.length > before) this.store.data.tasks = this.store.data.tasks!.filter(t => t !== task); throw error; }
    return task;
  }
  async claim(): Promise<Task | undefined> {
    if (this.store.data.queuePaused || this.store.data.tasks!.some(t => t.status === 'running')) return;
    const task = this.store.data.tasks!.find(t => t.status === 'queued' && projectAcceptsWork(this.store.data, t.project));
    if (!task) return;
    task.status = 'running'; task.startedAt = new Date().toISOString(); await this.store.save(); return task;
  }
  async finish(id: string, status: Task['status']): Promise<void> {
    const task = this.store.data.tasks!.find(t => t.id === id);
    if (!task) throw new Error('Task not found.');
    task.status = status; task.finishedAt = new Date().toISOString();
    const schedule = this.store.data.schedules!.find(s => s.id === task.scheduleId);
    if (schedule) schedule.lastStatus = status;
    await this.store.save();
  }
  async cancelTask(id: string): Promise<void> {
    const task = this.store.data.tasks!.find(t => t.id === id);
    if (!task || task.status !== 'queued') throw new Error('Only queued tasks can be cancelled here; use Stop for a running task.');
    await this.finish(id, 'cancelled');
  }
  /** Finding 4: the retry copy of a task, while it is still in the task list. */
  retryOf(task: Task): Task | undefined { return task.retriedAs ? this.store.data.tasks!.find(t => t.id === task.retriedAs) : undefined; }
  async retryTask(id: string): Promise<Task> {
    const task = this.store.data.tasks!.find(t => t.id === id);
    if (!task || !['failed', 'interrupted', 'cancelled'].includes(task.status)) throw new Error('Choose a failed or interrupted task.');
    if (task.prompt === '[Deleted session]') throw new Error('This task belongs to a permanently deleted chat.');
    // Finding 4: a replayed Retry button must not queue a second copy.
    const copy = this.retryOf(task);
    if (copy) throw new RetryExistsError(`This task was already retried as ${copy.id} (${copy.status}). ${['failed', 'interrupted', 'cancelled'].includes(copy.status) ? 'Retry that copy instead.' : 'Nothing new was queued.'}`);
    const retry = this.insert({ kind: task.kind, project: task.project, chatKey: task.chatKey, prompt: task.prompt, messageContext: task.messageContext ? { ...task.messageContext } : undefined, displayPrompt: task.displayPrompt, voiceInput: task.voiceInput, attachedFiles: task.attachedFiles, steers: task.steers?.map(s => ({ ...s, id: randomUUID(), status: 'preparing' })), interactive: task.interactive, settings: task.settings, ...(task.handoffFrom !== undefined ? { handoffFrom: task.handoffFrom } : {}), ...(task.planMode ? { planMode: true } : {}) });
    task.retriedAs = retry.id;
    try { await this.store.save(); }
    catch (error) { delete task.retriedAs; this.store.data.tasks = this.store.data.tasks!.filter(t => t !== retry); throw error; }
    return retry;
  }
  async prioritize(id: string): Promise<void> {
    const list = this.store.data.tasks!; const i = list.findIndex(t => t.id === id && t.status === 'queued');
    if (i < 0) throw new Error('Queued task not found.');
    list.unshift(...list.splice(i, 1)); await this.store.save();
  }
  /** B1: remembers why the queue paused so a later key recovery can resume an API pause, never an owner pause.
   * W48-09: retryAt (API pauses only) is when a transient failure is retried even without a key check. */
  async setPaused(paused: boolean, reason = 'owner', retryAt?: string): Promise<void> {
    const d = this.store.data; d.queuePaused = paused;
    if (paused) d.queuePauseReason = reason; else delete d.queuePauseReason;
    if (paused && retryAt && reason.startsWith('api:')) d.apiRetryAt = retryAt; else delete d.apiRetryAt;
    await this.store.save();
  }
  /** W48-09: queued tasks saved after a Claude API failure, oldest first. */
  savedApiTasks(): Task[] { return this.store.data.tasks!.filter(t => t.status === 'queued' && t.apiRetry); }
  /** W48-09: puts a task that failed on a Claude API problem back in its original queue position, so it runs before newer messages. */
  async requeue(id: string): Promise<void> {
    const task = this.store.data.tasks!.find(t => t.id === id);
    if (!task?.apiRetry) throw new Error('Only tasks saved after an API failure can be requeued.');
    task.status = 'queued'; delete task.startedAt; delete task.finishedAt; delete task.deadlineAt; delete task.failureKind;
    // Steers already answered stay answered; the others are delivered again with the re-run.
    for (const steer of task.steers ?? []) if (steer.status !== 'answered') steer.status = 'preparing';
    await this.store.save();
  }
  /** W48-09: drops saved tasks older than maxAgeMs, then the oldest beyond max. Dropped tasks become failed (Retry in /queue). */
  async dropSavedApiTasks(max: number, maxAgeMs: number, now = Date.now()): Promise<{ expired: Task[]; overflow: Task[] }> {
    const saved = this.savedApiTasks();
    const expired = saved.filter(t => now - Date.parse(t.apiRetry!.savedAt) > maxAgeMs);
    const kept = saved.filter(t => !expired.includes(t)).sort((a, b) => Date.parse(a.apiRetry!.savedAt) - Date.parse(b.apiRetry!.savedAt));
    const overflow = kept.slice(0, Math.max(0, kept.length - max));
    for (const task of [...expired, ...overflow]) { task.status = 'failed'; task.failureKind = 'api_failure'; task.finishedAt = new Date(now).toISOString(); }
    if (expired.length || overflow.length) await this.store.save();
    return { expired, overflow };
  }
  /** W48-09: /stop while nothing runs cancels the tasks waiting for the API. */
  async cancelSavedApiTasks(): Promise<Task[]> {
    const saved = this.savedApiTasks();
    for (const task of saved) { task.status = 'cancelled'; task.failureKind = 'owner_cancelled'; task.finishedAt = new Date().toISOString(); }
    if (saved.length) await this.store.save();
    return saved;
  }
  private makeSchedule(input: ScheduleInput, now: Date): Schedule {
    projectName(input.project);
    if (!input.name.trim() || input.name.length > 80 || !input.prompt.trim() || input.prompt.length > 10000) throw new Error('Use a short name and a nonempty task.');
    if (![input.at, input.cron, input.intervalMinutes].filter(v => v !== undefined).length || [input.at, input.cron, input.intervalMinutes].filter(v => v !== undefined).length !== 1) throw new Error('Choose exactly one: at, cron or intervalMinutes.');
    if (input.intervalMinutes !== undefined && (!Number.isSafeInteger(input.intervalMinutes) || input.intervalMinutes < 1)) throw new Error('Interval must be at least one whole minute.');
    const s: Schedule = { ...input, id: randomUUID().slice(0, 8), timezone: input.timezone ?? 'Asia/Kolkata', nextRun: '', enabled: true };
    s.nextRun = next(s, now);
    if (Date.parse(s.nextRun) <= +now) throw new Error('Choose a future date/time.');
    return s;
  }
  async createSchedule(input: ScheduleInput, now = new Date()): Promise<Schedule> {
    assertProjectWork(this.store.data, input.project);
    const s = this.makeSchedule(input, now); this.store.data.schedules!.push(s); await this.store.save(); return s;
  }
  async changeSchedule(id: string, action: 'pause' | 'resume' | 'delete', now = new Date()): Promise<void> {
    const list = this.store.data.schedules!; const s = list.find(s => s.id === id);
    if (!s) throw new Error('Schedule not found.');
    if (action === 'resume') assertProjectWork(this.store.data, s.project);
    // B5: a one-time schedule that already ran keeps its past nextRun; resuming it must not run it again.
    if (action === 'resume' && !s.cron && !s.intervalMinutes && s.lastRun) throw new Error('This one-time schedule already ran. Create a new schedule instead.');
    if (action === 'delete') this.store.data.schedules = list.filter(x => x.id !== id);
    else { s.enabled = action === 'resume'; if (s.enabled && (s.cron || s.intervalMinutes)) s.nextRun = next(s, now); }
    for (const task of this.store.data.tasks!.filter(t => t.scheduleId === id && t.status === 'queued')) {
      if (action !== 'resume') task.status = 'cancelled';
    }
    await this.store.save();
  }
  async editSchedule(id: string, input: ScheduleInput, now = new Date()): Promise<Schedule> {
    assertProjectWork(this.store.data, input.project);
    const old = this.store.data.schedules!.find(s => s.id === id); if (!old) throw new Error('Schedule not found.');
    const fresh = this.makeSchedule(input, now); fresh.id = old.id;
    this.store.data.schedules = this.store.data.schedules!.map(s => s.id === old.id ? fresh : s);
    for (const t of this.store.data.tasks!.filter(t => t.scheduleId === id && t.status === 'queued')) t.status = 'cancelled';
    await this.store.save(); return fresh;
  }
  async tick(now = new Date()): Promise<number> {
    let added = 0; let changed = false; const skipped: [Schedule, string][] = [];
    for (const s of this.store.data.schedules!) {
      if (!s.enabled || !projectAcceptsWork(this.store.data, s.project) || Date.parse(s.nextRun) > +now) continue;
      const occurrence = s.nextRun;
      if (!this.store.data.tasks!.some(t => t.scheduleId === s.id && ['queued', 'running'].includes(t.status))) {
        this.insert({ kind: s.kind, project: s.project, chatKey: 'schedule-' + s.id, prompt: s.prompt, scheduleId: s.id, occurrence, interactive: false }); added++;
        delete s.skipNoticed;
      } else {
        s.skippedRuns = (s.skippedRuns ?? 0) + 1; s.lastSkipped = occurrence;
        // Finding 14: one notice per skip streak (e.g. a long API pause), not one per occurrence.
        if (!s.skipNoticed) { s.skipNoticed = true; skipped.push([s, occurrence]); }
      }
      s.lastRun = occurrence;
      if (s.cron || s.intervalMinutes) s.nextRun = next(s, now); else s.enabled = false;
      changed = true;
    }
    if (changed) await this.store.save();
    for (const [s, occurrence] of skipped) await Promise.resolve(this.onSkip?.(s, occurrence)).catch(() => console.warn('Schedule skip notice failed; the skip is recorded.'));
    return added;
  }
}
