import path from 'node:path';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { redact } from './safety.js';

/** The journal keeps only this many newest lines. */
export const CRASH_LOG_MAX_LINES = 200;
/** Lifecycle markers; every other kind is a crash or fatal exit. */
const MARKERS = new Set(['start', 'clean_shutdown']);
/** Kinds that end the process, preferred as the reason for an abnormal end. */
const FATAL = ['uncaughtException', 'fatal', 'forced_exit', 'exit'];

/** at: time of the recorded crash; startedAt: start of the previous run (when no crash line exists). */
export interface PreviousRun { abnormal: boolean; at?: string; startedAt?: string; reason?: string; line?: string }

/** Shortest useful location of the first stack frame: src/x.ts:1:2, node:internal/..., or a file name. */
function topFrame(error: unknown): string {
  const frame = error instanceof Error ? (error.stack ?? '').split('\n').find(line => /^\s+at /.test(line)) : undefined;
  if (!frame) return '';
  const location = /\(([^()]+)\)\s*$/.exec(frame)?.[1] ?? frame.trim().replace(/^at\s+/, '');
  // The last src/, dist/ or tests/ folder: a deploy can live in .../project/src/src/x.ts.
  const cut = [...location.matchAll(/[\\/](?=(?:src|dist|tests)[\\/])/g)].at(-1)?.index;
  const project = cut === undefined ? undefined : location.slice(cut + 1);
  return (project ?? (location.startsWith('node:') ? location : path.basename(location))).replaceAll('\\', '/');
}

/**
 * W48-09: process-level crash journal (<DATA_DIR>/bot/crash.log). Each line holds
 * the ISO time, a kind, the error name and message and the top stack frame,
 * passed through the bot's redaction; never environment values or raw objects.
 * Writes are synchronous so they survive process.exit().
 */
export class CrashJournal {
  constructor(readonly file: string, private secrets: string[] = []) {}

  /** Formats one sanitized single-line entry. */
  line(kind: string, error?: unknown, now = new Date()): string {
    const name = error instanceof Error ? error.name : error === undefined ? '' : typeof error;
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const frame = topFrame(error);
    const text = redact([name && message ? `${name}: ${message}` : name || message, frame && '@ ' + frame].filter(Boolean).join(' '), this.secrets)
      .replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    return `${now.toISOString()} ${kind.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}${text ? ' ' + text : ''}`;
  }

  /** Appends one line and keeps the newest CRASH_LOG_MAX_LINES. Never throws. */
  record(kind: string, error?: unknown, now = new Date()): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      appendFileSync(this.file, this.line(kind, error, now) + '\n', { mode: 0o600 });
      const lines = this.lines();
      if (lines.length > CRASH_LOG_MAX_LINES) writeFileSync(this.file, lines.slice(-CRASH_LOG_MAX_LINES).join('\n') + '\n', { mode: 0o600 });
    } catch { /* The journal is best effort; logging must never crash the worker. */ }
  }

  lines(): string[] {
    try { return readFileSync(this.file, 'utf8').split('\n').filter(Boolean); } catch { return []; }
  }

  /** The newest crash line (lifecycle markers excluded), for /health. */
  lastCrash(): string | undefined {
    return this.lines().findLast(line => !MARKERS.has(line.split(' ')[1] ?? ''));
  }

  /** How the previous run ended. Read this before recording the new start marker. */
  previousRun(): PreviousRun {
    const lines = this.lines(), kindOf = (line: string) => line.split(' ')[1] ?? '';
    const start = lines.findLastIndex(line => kindOf(line) === 'start');
    if (start < 0) return { abnormal: false };
    const after = lines.slice(start + 1), startedAt = lines[start].split(' ')[0];
    const fatal = after.findLastIndex(line => FATAL.includes(kindOf(line)));
    // A requested shutdown counts as clean unless a fatal line follows it (a late async error does not).
    if (after.findLastIndex(line => kindOf(line) === 'clean_shutdown') > fatal) return { abnormal: false };
    const describe = (line: string) => { const [, kind, ...rest] = line.split(' '); return `${kind}${rest.length ? ': ' + rest.join(' ') : ''}`; };
    if (fatal >= 0) return { abnormal: true, at: after[fatal].split(' ')[0], startedAt, line: after[fatal], reason: describe(after[fatal]) };
    const logged = after.findLast(line => !MARKERS.has(kindOf(line)));
    return { abnormal: true, startedAt, ...(logged ? { line: logged } : {}),
      reason: 'no fatal error was recorded; the server may have run out of memory or restarted the worker' + (logged ? ` (last logged error: ${describe(logged)})` : '') };
  }
}
