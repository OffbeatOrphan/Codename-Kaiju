import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLineReader } from './ipc.js';

/** A child that has not said `ready` by then is ended and started again. */
export const READY_LIMIT_MS = 10_000;
const RESTART_BASE_WAIT_MS = 1_000;
const RESTART_MAX_WAIT_MS = 10_000;
const UPTIME_RESET_MS = 60_000;
/** Both within the 3 s Codename: Kaiju's own shutdown waits for stop(). */
const STOP_SIGTERM_MS = 1_500;
const STOP_SIGKILL_MS = 2_500;

const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'LANG',
  'LC_ALL',
  'RUST_LOG',
  'RUST_BACKTRACE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'STANDIN_NOTES',
  'STANDIN_STATE',
  'STANDIN_LOGIN',
] as const;

/** Minimal runtime environment for the child process so parent API keys and passwords never enter its environment. */
export function filteredChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = source[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

export interface Program {
  readonly running: boolean;
  start(): void;
  stop(): Promise<void>;
}

interface ProgramDeps {
  /** The program and its arguments, for a child with this control socket. */
  command: (socketPath: string) => [file: string, args: string[]];
  /** Filtered environment for the child process (defaults to `filteredChildEnv`). */
  env?: () => NodeJS.ProcessEnv;
  log: (message: string) => void;
  /** The child listens on its control socket, a path no other child has. */
  onReady: (socketPath: string) => void;
  /** The child that was up, or starting, is gone. Not called for one `stop` ended. */
  onGone: () => void;
}

/**
 * Runs the Yamata Reactor's program as a child process and keeps it running: started again when it stops, at once the first
 * time, then after a wait that doubles until a child stays up for a minute.
 */
export function createProgram({ command, env = filteredChildEnv, log, onReady, onGone }: ProgramDeps): Program {
  let running = false;
  let child: ChildProcess | null = null;
  let restarts = 0;
  let restartTimer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | null = null;

  function startChild(): void {
    // A folder of its own, so that a child on its way out never takes the next one's socket with it.
    let folder: string | undefined;
    let proc: ChildProcess | null = null;
    const removeFolder = (): void => {
      try { if (folder) fs.rmSync(folder, { recursive: true, force: true }); } catch { /* it stays in the temp folder */ }
    };

    let over = false;
    const gone = (why: string): void => {
      if (over) return;
      over = true;
      clearTimeout(readyTimer);
      clearTimeout(uptimeTimer);
      process.off('exit', removeFolder);
      removeFolder();
      if (child !== proc) return; // stop() ended it
      child = null;
      log(why);
      onGone();
      const wait = restarts === 0 ? 0 : Math.min(RESTART_MAX_WAIT_MS, RESTART_BASE_WAIT_MS * 2 ** (restarts - 1));
      restarts += 1;
      restartTimer = setTimeout(startChild, wait);
      restartTimer.unref();
    };

    let uptimeTimer: NodeJS.Timeout | undefined;
    const readyTimer = setTimeout(() => {
      log(`not ready in ${READY_LIMIT_MS / 1000} s, ending it`);
      proc?.kill('SIGKILL');
    }, READY_LIMIT_MS);
    readyTimer.unref();

    try {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kaiju-distributor-')); // only this user can open it
      process.once('exit', removeFolder);
      const socketPath = path.join(folder, 'control.sock');
      const [file, args] = command(socketPath);
      const started = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], env: env() });
      child = proc = started;
      started.stdin.on('error', () => {}); // it ended first

      let ready = false;
      const out = createLineReader(line => {
        if (ready || over || child !== proc || line.trim() !== 'ready') return;
        ready = true;
        clearTimeout(readyTimer);
        uptimeTimer = setTimeout(() => { restarts = 0; }, UPTIME_RESET_MS);
        uptimeTimer.unref();
        log('ready');
        onReady(socketPath);
      });
      started.stdout.on('data', chunk => out.push(chunk));
      const err = createLineReader(log);
      started.stderr.on('data', chunk => err.push(chunk));
      started.stderr.on('end', () => err.end());
      started.once('error', e => gone(`failed to start: ${e.message}`));
      started.once('exit', (code, signal) => gone(signal ? `stopped by ${signal}` : `exited with code ${code}`));
    } catch (e) {
      gone(`failed to start: ${(e as Error).message}`);
    }
  }

  return {
    get running() { return running; },

    start(): void {
      if (running) return;
      running = true;
      restarts = 0;
      // The last child lets go of the catalog and the cache folder only once it is gone.
      if (stopping) void stopping.then(() => { if (running && !child) startChild(); });
      else startChild();
    },

    stop(): Promise<void> {
      running = false;
      clearTimeout(restartTimer);
      const proc = child;
      child = null;
      if (proc) {
        stopping = new Promise<void>(resolve => {
          const kill = (signal: NodeJS.Signals, ms: number) => setTimeout(() => proc.kill(signal), ms).unref();
          const timers = [kill('SIGTERM', STOP_SIGTERM_MS), kill('SIGKILL', STOP_SIGKILL_MS)];
          const ended = (): void => {
            timers.forEach(clearTimeout);
            stopping = null;
            resolve();
          };
          proc.once('exit', ended);
          proc.once('error', ended);
          proc.stdin?.end();
        });
      }
      return stopping ?? Promise.resolve();
    },
  };
}
