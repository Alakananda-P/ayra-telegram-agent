import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { loadAyraConfig, configSecrets } from './config.js';
import { StateStore } from './state.js';
import { Telegram, TelegramError } from './telegram.js';
import { Controller } from './controller.js';
import { poll } from './polling.js';
import { UsageLedger } from './usage.js';
import { scopedMemory } from './memory.js';
import { KeyPool } from './key-pool.js';
import { ResilientRunner } from './recovery.js';
import { perplexityProbe } from './codex-rpc.js';
import { CrashJournal, type PreviousRun } from './crash-journal.js';

let journal: CrashJournal | undefined;
let fatalRecorded = false;
const STARTUP_TELEGRAM_ATTEMPTS = 6;
let shutdownRequested = false;

async function main(): Promise<void> {
  const config = loadAyraConfig();
  if (process.argv.includes('--check')) {
    console.log(`AYRA configuration valid: Codex via Perplexity, ${config.model}, ${config.effort}; private owner configured. No network calls made.`);
    return;
  }
  const { CodexRunner } = await import('./codex-runner.js');
  for (const dir of ['home', 'codex', 'workspaces', 'bot']) await mkdir(path.join(config.dataDir, dir), { recursive: true, mode: 0o700 });
  journal = new CrashJournal(path.join(config.dataDir, 'bot', 'crash.log'), configSecrets(config));
  const previousRun: PreviousRun = journal.previousRun();
  journal.record('start');
  if (previousRun.abnormal) console.warn(`Previous run ended abnormally: ${previousRun.reason ?? 'unknown'}.`);
  const store = await StateStore.open(path.join(config.dataDir, 'bot', 'state.json'));
  const memoryStats = await scopedMemory(config.dataDir, configSecrets(config), store.data.project).list();
  console.log(JSON.stringify({ event: 'memory_storage_ready', topics: memoryStats.totalTopics, bytes: memoryStats.totalBytes, applicationStorageCap: null }));
  const ledger = await UsageLedger.open(path.join(config.dataDir, 'bot', 'usage.jsonl'));
  const totals = ledger.totals();
  console.log(`Usage ledger ready: sessions=${totals.sessions}; partial=${totals.partial}.`);
  const telegram = new Telegram(config.token, configSecrets(config));
  telegram.timeline = store;
  const startupCall = async <T,>(method: string): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try { return await telegram.call<T>(method); }
      catch (error) {
        if (!(error instanceof TelegramError) || error.code !== 0 || attempt >= STARTUP_TELEGRAM_ATTEMPTS) throw error;
        console.warn(`Telegram not reachable at startup (${method}, try ${attempt}/${STARTUP_TELEGRAM_ATTEMPTS}, network ${error.networkCode ?? 'unknown'}); retrying.`);
        await new Promise(resolve => setTimeout(resolve, Math.min(15_000, 2_000 * 2 ** (attempt - 1))));
      }
    }
  };
  await startupCall('getMe');
  const webhook = await startupCall<{ url?: string }>('getWebhookInfo');
  if (webhook.url) throw new Error('This bot already has a webhook. Remove it explicitly or use a dedicated bot before starting polling.');
  const keys = new KeyPool(config, store, perplexityProbe);
  await keys.initialize();
  const runner = new ResilientRunner(config, store, c => new CodexRunner(c), undefined, keys);
  const controller = new Controller(config, store, telegram, runner, ledger, undefined, keys);
  controller.crashJournal = journal;
  const shutdown = new AbortController();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    void keys.stop().catch(() => {});
    const forcedExit = setTimeout(() => { fatalRecorded = true; journal?.record('forced_exit', 'shutdown took longer than 25 s'); process.exit(1); }, 25_000);
    forcedExit.unref();
    void controller.stop().catch(() => {}).finally(() => clearTimeout(forcedExit));
  };
  const onSignal = (signal: NodeJS.Signals) => { if (!stopping) journal?.record('clean_shutdown', signal); shutdownRequested = true; stop(); };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  process.on('exit', code => {
    if (stopping) return;
    console.error(`Worker exited without a shutdown request (code ${code}).`);
    if (!fatalRecorded) journal?.record('exit', `exit without a shutdown request (code ${code})`);
  });
  try {
    await controller.prepareSessions(shutdown.signal);
    await telegram.call('setMyCommands', { commands: [
      { command: 'help', description: 'Commands and capabilities' },
      { command: 'menu', description: 'Open control panel' },
      { command: 'model', description: 'Choose AI model' },
      { command: 'efforts', description: 'Choose reasoning effort' },
      { command: 'session', description: 'Saved chats and resume' },
      { command: 'rename', description: 'Rename the current chat' },
      { command: 'memory', description: 'Shared long-term memory' },
      { command: 'correct', description: 'Confirm a project or firm correction' },
      { command: 'corrections', description: 'View project or firm correction history' },
      { command: 'token', description: 'Lifetime tokens by model' },
      { command: 'cost', description: 'Lifetime estimated cost' },
      { command: 'status', description: 'Current task and execution limits' },
      { command: 'stop', description: 'Stop current task' },
      { command: 'pc', description: 'Remote PC status / connect / disconnect' },
      { command: 'plan', description: 'Plan a task first, approve before changes' },
      { command: 'new', description: 'Fresh conversation, keep files' },
      { command: 'fresh', description: 'New conversation with completed-work summary' },
      { command: 'project', description: 'Create or switch project' },
      { command: 'projects', description: 'Projects, archive, restore and Trash' },
      { command: 'files', description: 'List project files' },
      { command: 'get', description: 'Download a project file' },
      { command: 'checkpoint', description: 'Download partial work in this project' },
      { command: 'workers', description: 'Project workers, results and cancellation' },
      { command: 'batch', description: 'Collect photos and files in a batch' },
      { command: 'process', description: 'Process waiting photos and files' },
      { command: 'queue', description: 'Tasks, priority, pause and retry' },
      { command: 'schedules', description: 'Reminders and recurring tasks' },
      { command: 'background', description: 'Background scripts, output and stop controls' },
      { command: 'clock', description: 'Current India time' },
      { command: 'games', description: 'Quiz, rapid fire, tic tac toe, hangman' },
      { command: 'trash', description: 'Restore deleted chats within 48 hours' },
      { command: 'backup', description: 'Encrypted export and restore' },
      { command: 'health', description: 'API, Telegram, disk and queue health' },
      { command: 'keys', description: 'API key status and recovery history' },
    ], scope: { type: 'chat', chat_id: config.owner } }).catch(() => {});
    await telegram.call('setChatMenuButton', { chat_id: config.owner, menu_button: { type: 'commands' } }).catch(() => {});
    await controller.cleanIndicators();
    await controller.menu();
    await controller.restartNotice(previousRun).catch(() => {});
    console.log('Private AYRA Telegram worker started.');
    controller.start();
    keys.start();
    // Every background timer is unref'd; keep polling alive until shutdown.
    keepAlive = setInterval(() => {}, 2 ** 30);
    await poll(telegram, store, message => controller.handle(message), shutdown.signal, callback => controller.callback(callback), async (_failures, outage) => {
      await telegram.send(config.owner, `Telegram connection recovered after ${Math.ceil(outage.durationMs / 1000)}s. Queued work and stored files are preserved. Check /health for the latest status.`);
    }, { onConflict: () => telegram.send(config.owner, 'Another process is polling this bot (Telegram 409 conflict). Stop the other process using AYRA_TELEGRAM_BOT_TOKEN or remove its webhook.') }, answer => controller.pollAnswer(answer));
  } finally {
    clearInterval(keepAlive);
    stop();
    await controller.stop();
    await keys.stop();
  }
}

// Never let Node dump an error object (it may carry request secrets); log only its name and code frames.
function crashLine(kind: string, error: unknown): string {
  const frames = error instanceof Error ? (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 3).map(line => line.trim().replace(/\(.*[\\/]((?:src|dist)[\\/][^)]+)\)/, '($1)')).join(' | ') : '';
  return `${kind}: ${error instanceof Error ? error.name : typeof error}${frames ? ' ' + frames : ''}`;
}
process.on('unhandledRejection', error => { console.error(crashLine('Unhandled async error; the worker keeps running', error)); journal?.record('unhandledRejection', error); });
process.on('uncaughtException', error => { console.error(crashLine('Uncaught error; the worker restarts', error)); fatalRecorded = true; journal?.record('uncaughtException', error); process.exit(1); });

main().catch(error => {
  if (!fatalRecorded && !shutdownRequested) { fatalRecorded = true; journal?.record('fatal', error); }
  if (error instanceof TelegramError) console.error(`${error.message} Network: ${error.networkCode ?? 'none'}.`);
  else if (error instanceof Error && /^(Set AYRA_|Invalid AYRA_|AYRA_|This bot already|Cannot load bot state)/.test(error.message)) console.error(error.message);
  else console.error('Startup/runtime failed. Check configuration, credentials and persistent storage.');
  process.exitCode = 1;
});
