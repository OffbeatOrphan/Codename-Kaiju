import crypto from 'node:crypto';
import fs from 'node:fs';
import { DEFAULT_PLAN_CONNECTIONS, isAltmountBuiltIn } from '../backends/altmountBuiltIn.js';
import { appProvider, config, configData, saveConfigFile } from '../config/index.js';
import type { UsenetProvider } from '../types.js';
import { runCheck, type RunningCheck } from './check.js';
import { CALL_TIMEOUT_MS, errorOf, jsonObject, openSocketStream, socketCall, worked, type OpenStream, type SocketReply } from './ipc.js';
import { createProgram, READY_LIMIT_MS } from './program.js';
import type { CopyAnswers, CopyCheck, CopyToCheck, Distributor, DistributorHealth, DistributorNotice, LoginTestResult } from './types.js';

export type { CheckVerdict, CopyAnswers, CopyCheck, CopyToCheck, Distributor, DistributorHealth, DistributorNotice, ShortOf } from './types.js';

const DEFAULT_BIN = '/app/kaiju-distributor';
const DEFAULT_ALTMOUNT_HOST = 'codename-kaiju';
const ALTMOUNT_PORT = 1190;
const KAIJU_HOST = '127.0.0.1';
const KAIJU_PORT = 1191;
const ALTMOUNT_BACKEND = 'altmount';
const NOT_RUNNING = 'the Distributor is not running';

/** A check waits no longer for a Distributor that takes checks: its start and its config. */
const CHECK_WAIT_MS = READY_LIMIT_MS + CALL_TIMEOUT_MS;
/** The program's own limit for a login is 10 s, after the wait for a connection of the plan. */
const LOGIN_TEST_TIMEOUT_MS = 20_000;
/** The waits before a config, or the notices, are tried again: doubling. */
const CONFIG_RETRY_MS = { first: 1_000, most: 30_000 };
const NOTICES_RETRY_MS = { first: 250, most: 10_000 };

interface Login { username: string; password: string }

/** A copy the Distributor was told of, and how it stands: told again to a Distributor that was started again. */
interface KnownCopy {
  registration: { id: string; backend: string; pieces: string[]; extras?: string[]; first_pieces?: string[]; episodes?: number };
  verified: boolean;
  refused: boolean;
  playing: boolean;
}

const env = (name: string): string => process.env[name]?.trim() ?? '';
const binPath = (): string => env('KAIJU_DISTRIBUTOR_BIN') || DEFAULT_BIN;

function randomLogin(prefix: string): Login {
  return { username: `${prefix}-${crypto.randomBytes(12).toString('hex')}`, password: crypto.randomBytes(24).toString('base64url') };
}

function isNotice(n: Record<string, unknown> | null): boolean {
  return !!n && (n.type === 'hole' || n.type === 'big_hole') && typeof n.copy === 'string'
    && [n.missing, n.at, n.of].every(v => typeof v === 'number');
}

/** A control socket that is not there yet, and those waiting for it. */
function awaitedSocket() {
  let socketPath: string | null = null;
  const waiting = new Set<{ resolve: (path: string) => void; reject: (err: Error) => void }>();
  const letGo = (settle: (w: { resolve: (path: string) => void; reject: (err: Error) => void }) => void): void => {
    const all = [...waiting];
    waiting.clear();
    all.forEach(settle);
  };
  return {
    get path() { return socketPath; },
    set(path: string): void {
      socketPath = path;
      letGo(w => w.resolve(path));
    },
    /** There is none (any more): whoever waits is told why. */
    clear(why: string): void {
      socketPath = null;
      letGo(w => w.reject(new Error(why)));
    },
    wait(ms: number): Promise<string> {
      if (socketPath) return Promise.resolve(socketPath);
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: (path: string) => { clearTimeout(timer); resolve(path); },
          reject: (err: Error) => { clearTimeout(timer); reject(err); },
        };
        const timer = setTimeout(() => {
          waiting.delete(waiter);
          reject(new Error('the Distributor did not start in time'));
        }, ms);
        waiting.add(waiter);
      });
    },
  };
}

/** Runs `kaiju-distributor` as a child process and drives it over a private unix socket (distributor/README.md). */
export function createDistributor(): Distributor {
  // Made once per start of Codename: Kaiju: its own door's login, the same for every child.
  const kaijuLogin = randomLogin('kaiju');
  /** Every login and host the program was ever told: none may show in a log line, an error or a reason. */
  const secrets = new Set<string>();
  const copies = new Map<string, KnownCopy>();
  const checks = new Set<RunningCheck>();
  const noticeListeners = new Set<(n: DistributorNotice) => void>();

  /** The child that said `ready`: it takes a config, a login test and the health question. */
  const ready = awaitedSocket();
  /** The same child once it has its config and the copies it must know: it takes checks and copy calls. */
  const open = awaitedSocket();
  let configChain: Promise<unknown> = Promise.resolve();
  /** The config the child now up took. */
  let taken = '';
  let configRetry: NodeJS.Timeout | undefined;
  let configWait = CONFIG_RETRY_MS.first;
  let lastConfigError = '';
  let altmountConnections: number | null = null;
  let loginUnsaved = false;
  let notices: OpenStream | undefined;
  let noticesRetry: NodeJS.Timeout | undefined;
  let gen = 0;

  function keepSecret(...values: (string | undefined)[]): void {
    for (const v of values) if (v && v.length >= 3) secrets.add(v);
  }
  keepSecret(kaijuLogin.username, kaijuLogin.password);

  function redact(text: string): string {
    let out = text;
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, '[redacted]');
    return out;
  }

  const log = (message: string): void => console.log(`🧭 Distributor: ${redact(message)}`);

  const inUse = (): boolean =>
    !!fs.statSync(binPath(), { throwIfNoEntry: false })?.isFile() && (isAltmountBuiltIn() || !!env('KAIJU_DISTRIBUTOR_HOST'));

  const savedProvider = (): UsenetProvider | undefined => appProvider(config.healthChecks?.providers ?? []);

  /** The provider as the program reads it (nntp.Provider). */
  function wireProvider(p: UsenetProvider, verifyTls = config.healthChecks?.verifyTlsCertificates !== false) {
    keepSecret(p.host, p.username, p.password);
    const tls = p.useTLS !== false;
    return { host: p.host, port: p.port || (tls ? 563 : 119), tls, verify_tls: verifyTls, username: p.username ?? '', password: p.password ?? '' };
  }

  /** AltMount's login to its door, made once and kept in config.json, since AltMount keeps its own copy. One that cannot
   *  be saved works until the next start; the save is tried again each time it is asked for. */
  function altmountLogin(): Login {
    let login = configData.distributor?.altmountLogin;
    if (!login?.username || !login.password) {
      login = randomLogin('am');
      configData.distributor = { ...configData.distributor, altmountLogin: login };
      loginUnsaved = true;
    }
    keepSecret(login.username, login.password);
    if (loginUnsaved) {
      try {
        saveConfigFile(configData);
        loginUnsaved = false;
      } catch (err) {
        log(`AltMount's login could not be saved: ${(err as Error).message}`);
      }
    }
    return { username: login.username, password: login.password };
  }

  /** Sends the saved provider, plan and numbers, unless the child now up has just these. */
  async function sendConfig(): Promise<string> {
    const provider = savedProvider();
    if (!provider && taken) startWithout();
    if (!inUse() || !provider) return '';
    if (!program.running) return NOT_RUNNING;
    const body = {
      provider: wireProvider(provider),
      plan_connections: provider.connections && provider.connections > 0 ? provider.connections : DEFAULT_PLAN_CONNECTIONS,
      settings: configData.distributor?.settings ?? {},
      backends: { [ALTMOUNT_BACKEND]: altmountLogin(), kaiju: kaijuLogin },
    };
    const text = JSON.stringify(body);
    if (ready.path && taken === text) return '';

    let refused = false;
    try {
      const deadline = Date.now() + CALL_TIMEOUT_MS;
      const socketPath = await ready.wait(CALL_TIMEOUT_MS);
      const reply = await socketCall(socketPath, 'PUT', '/v1/config', body, Math.max(1, deadline - Date.now()));
      refused = reply.status >= 400 && reply.status < 500;
      if (!worked(reply)) throw new Error(errorOf(reply));
      const connections = jsonObject(reply.body)?.altmount_connections;
      if (typeof connections !== 'number') throw new Error('the answer to the config names no connections for AltMount');
      altmountConnections = connections;
      lastConfigError = '';
      configWait = CONFIG_RETRY_MS.first;
      clearTimeout(configRetry);
      if (ready.path === socketPath) {
        taken = text;
        if (!open.path) await restoreCopies(socketPath);
      }
      if (ready.path === socketPath) open.set(socketPath);
      return '';
    } catch (err) {
      const message = redact((err as Error).message);
      if (message !== lastConfigError) log(`config failed: ${message}`);
      lastConfigError = message;
      if (refused) {
        // The same config would be refused again: the next save sends another. No check waits for that.
        if (!open.path) open.clear('the Distributor refused its config');
      } else if (ready.path) {
        clearTimeout(configRetry);
        configRetry = setTimeout(() => void configure(), configWait).unref();
        configWait = Math.min(CONFIG_RETRY_MS.most, configWait * 2);
      }
      return message;
    }
  }

  /** The provider was deleted: a new child knows no login, and takes none until there is a provider again. */
  function startWithout(): void {
    log('no provider any more, starting again without one');
    altmountConnections = null;
    void program.stop();
    childGone('distributor_stopped');
    program.start();
  }

  function configure(): Promise<string> {
    const sent = configChain.then(sendConfig);
    configChain = sent;
    return sent;
  }

  /** Registers a copy as it stands, without checking it. */
  const restore = (socketPath: string, { registration, verified, refused, playing }: KnownCopy): Promise<SocketReply> =>
    socketCall(socketPath, 'POST', '/v1/copies', { ...registration, restore: { verified, refused, playing } });

  /** A Distributor that was started again knows no copy. Those with a check waiting for it are registered by that check. */
  async function restoreCopies(socketPath: string): Promise<void> {
    const waiting = new Set([...checks].map(c => c.id));
    const restored = await Promise.allSettled([...copies.values()]
      .filter(c => !waiting.has(c.registration.id))
      .map(async c => {
        const reply = await restore(socketPath, c);
        if (!worked(reply)) throw new Error(errorOf(reply));
      }));
    for (const r of restored) if (r.status === 'rejected') log(`a copy could not be restored: ${(r.reason as Error).message}`);
  }

  function endChecks(reason: string, id?: string): void {
    for (const check of [...checks]) if (id === undefined || check.id === id) check.end(reason);
  }

  /** One call about a copy. A copy Codename: Kaiju knows and the program does not is registered as it stands now. */
  async function copyCall(method: string, id: string, action = '', body?: unknown): Promise<void> {
    try {
      if (!program.running) throw new Error(NOT_RUNNING);
      const deadline = Date.now() + CALL_TIMEOUT_MS;
      const socketPath = await open.wait(CALL_TIMEOUT_MS);
      let reply = await socketCall(socketPath, method, `/v1/copies/${encodeURIComponent(id)}${action}`, body, Math.max(1, deadline - Date.now()));
      const known = copies.get(id);
      if (reply.status === 404 && known) reply = await restore(socketPath, known);
      if (!worked(reply) && !(reply.status === 404 && method === 'DELETE')) throw new Error(errorOf(reply));
    } catch (err) {
      throw new Error(redact((err as Error).message));
    }
  }

  function openNotices(socketPath: string, wait = NOTICES_RETRY_MS.first): void {
    const askedAt = Date.now();
    notices = openSocketStream(socketPath, 'GET', '/v1/notices', undefined, {
      onLine(line) {
        const notice = jsonObject(line);
        if (!isNotice(notice)) return;
        for (const listener of [...noticeListeners]) {
          try {
            listener(notice as unknown as DistributorNotice);
          } catch (err) {
            log(`a notice's listener failed: ${(err as Error).message}`);
          }
        }
      },
      onEnd(refusal) {
        if (ready.path !== socketPath) return;
        if (Date.now() - askedAt > NOTICES_RETRY_MS.most) wait = NOTICES_RETRY_MS.first; // it had worked
        // One line for a run of failures, however long it lasts.
        if (wait === NOTICES_RETRY_MS.first) log(`the notices ended${refusal ? `: ${errorOf(refusal)}` : ''}, asking for them again`);
        noticesRetry = setTimeout(() => openNotices(socketPath, Math.min(NOTICES_RETRY_MS.most, wait * 2)), wait).unref();
      },
    });
  }

  /** No child is up: what waited for it is told, what it was doing is over. */
  function childGone(reason: string): void {
    gen++;
    ready.clear('the Distributor stopped');
    open.clear('the Distributor stopped');
    taken = '';
    configWait = CONFIG_RETRY_MS.first;
    clearTimeout(configRetry);
    clearTimeout(noticesRetry);
    notices?.close();
    endChecks(reason);
  }

  const program = createProgram({
    command: socketPath => [binPath(), ['-socket', socketPath, '-altmount', `:${ALTMOUNT_PORT}`, '-kaiju', `${KAIJU_HOST}:${KAIJU_PORT}`]],
    log,
    onReady(socketPath) {
      ready.set(socketPath);
      void configure();
      openNotices(socketPath);
    },
    onGone: () => childGone('distributor_stopped'),
  });

  function check(copy: CopyToCheck): CopyCheck {
    const { id, pieces, extras, firstPieces, episodes } = copy;
    endChecks('checked_again', id);
    const known: KnownCopy = {
      registration: {
        id, backend: ALTMOUNT_BACKEND, pieces,
        ...(extras?.length ? { extras } : {}), ...(firstPieces?.length ? { first_pieces: firstPieces } : {}), ...(episodes ? { episodes } : {}),
      },
      verified: false, refused: false, playing: false,
    };
    copies.set(id, known);
    const running = runCheck({
      id,
      body: known.registration,
      socket: program.running && savedProvider() ? open.wait(CHECK_WAIT_MS) : Promise.reject(new Error(NOT_RUNNING)),
      redact,
      on(event) {
        if (event === 'send') known.verified = true;
        else if (event === 'bad') known.refused = true; // the program refuses it by itself
        else checks.delete(running);
      },
    });
    checks.add(running);
    return { id, send: running.send, gate: running.gate, stop: running.stop };
  }

  async function loginTest(p: UsenetProvider & { verifyTlsCertificates?: boolean }): Promise<LoginTestResult> {
    const provider = wireProvider(p, p.verifyTlsCertificates);
    try {
      if (!program.running) throw new Error(NOT_RUNNING);
      const reply = await socketCall(await ready.wait(CALL_TIMEOUT_MS), 'POST', '/v1/login-test', provider, LOGIN_TEST_TIMEOUT_MS);
      const answer = jsonObject(reply.body);
      if (!worked(reply) || !answer) throw new Error(errorOf(reply));
      const message = typeof answer.message === 'string' ? redact(answer.message) : '';
      return { ok: answer.ok === true, message, code: typeof answer.code === 'number' ? answer.code : 0 };
    } catch (err) {
      return { ok: false, message: redact((err as Error).message) };
    }
  }

  /** What a GET of the program up now answers, or null. */
  async function get(path: string): Promise<Record<string, unknown> | null> {
    if (!ready.path) return null;
    const reply = await socketCall(ready.path, 'GET', path).catch(() => null);
    return reply && worked(reply) ? jsonObject(reply.body) : null;
  }

  async function answers(id: string): Promise<CopyAnswers | null> {
    const said = await get(`/v1/copies/${encodeURIComponent(id)}`);
    return said && { unanswered: said.unanswered === true, late: said.late === true, missing: said.missing === true };
  }

  async function health(): Promise<DistributorHealth | null> {
    const answer = await get('/v1/health');
    if (!answer) return null;
    const pool = (answer.pool ?? {}) as { open?: unknown; login_error?: unknown };
    return {
      configured: answer.configured === true,
      open: typeof pool.open === 'number' ? pool.open : 0,
      loginError: typeof pool.login_error === 'string' ? redact(pool.login_error) : '',
    };
  }

  return {
    inUse,
    start(): void {
      if (inUse()) program.start();
    },
    stop(): Promise<void> {
      const stopped = program.stop();
      childGone('stopped');
      return stopped;
    },
    configure,
    check,
    loginTest,
    health,
    generation: () => gen,
    refuse(id): Promise<void> {
      const known = copies.get(id);
      if (known) Object.assign(known, { refused: true, playing: false });
      endChecks('refused', id);
      return copyCall('POST', id, '/refuse');
    },
    playing(id, playing): Promise<void> {
      const known = copies.get(id);
      if (known) known.playing = playing && !known.refused;
      return copyCall('POST', id, '/playing', { playing });
    },
    forget(id): Promise<void> {
      copies.delete(id);
      endChecks('forgotten', id);
      return copyCall('DELETE', id);
    },
    answers,
    altmountDoor() {
      if (altmountConnections === null) return null;
      return { host: env('KAIJU_DISTRIBUTOR_HOST') || DEFAULT_ALTMOUNT_HOST, port: ALTMOUNT_PORT, ...altmountLogin(), connections: altmountConnections };
    },
    ownDoor: real => ({ ...real, host: KAIJU_HOST, port: KAIJU_PORT, useTLS: false, ...kaijuLogin }),
    onNotice(listener): () => void {
      noticeListeners.add(listener);
      return () => { noticeListeners.delete(listener); };
    },
  };
}

export const distributor: Distributor = createDistributor();
