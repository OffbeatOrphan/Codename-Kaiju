/**
 * NNTP Connection Management
 *
 * Handles NNTP authentication, TLS/plain connections, timeout handling,
 * and connection pooling for reusing authenticated sockets within a batch.
 *
 * Every health-check connection takes a slot from one process-wide limit,
 * so health checks never hold more Usenet connections
 * than the cap across all workers, batches and providers combined. That
 * leaves the rest of the provider's connection limit for playback.
 *
 * TLS certificates are checked by default. The "Verify TLS
 * Certificates" setting can turn the check off for a server the user trusts.
 */

import * as net from 'net';
import * as tls from 'tls';

type NntpSocket = net.Socket | tls.TLSSocket;
type NntpProvider = { host: string; port: number; useTLS: boolean; username: string; password: string };

/** Default total health-check connections, shared by all workers and providers. */
export const DEFAULT_HEALTH_CHECK_CONNECTION_CAP = 8;
const MAX_HEALTH_CHECK_CONNECTION_CAP = 100;

/** A cap as the limiter keeps it: a whole number from 1 to 100, else the default. */
function capOf(cap: number): number {
  const n = Math.floor(cap);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_HEALTH_CHECK_CONNECTION_CAP) : DEFAULT_HEALTH_CHECK_CONNECTION_CAP;
}

/**
 * Counts open health-check connections against the cap. A slot is held from
 * just before connecting until the socket closes, including while the socket
 * sits idle in a pool. When a caller has to wait, one idle pooled socket is
 * closed to make room, so idle sockets never block an active check.
 */
class ConnectionLimiter {
  private cap = DEFAULT_HEALTH_CHECK_CONNECTION_CAP;
  private open = 0;
  private waiters: Array<{ grant: () => void; cancel: () => void }> = [];
  private idle = new Set<() => void>();
  /** The open peak windows: each keeps the most slots held at once since it opened. */
  private windows = new Set<{ peak: number }>();

  /** Start keeping the most slots held at once, from what is held now; `close` ends it and gives that peak. */
  peakWindow(): { close: () => number } {
    const w = { peak: this.open };
    this.windows.add(w);
    return { close: () => { this.windows.delete(w); return w.peak; } };
  }

  private noteHeld(): void {
    for (const w of this.windows) w.peak = Math.max(w.peak, this.open);
  }

  setCap(cap: number): void {
    this.cap = capOf(cap);
    // Cap lowered: close idle pooled sockets now instead of waiting for them.
    let excess = this.open - this.cap;
    while (excess-- > 0 && this.idle.size > 0) this.evictOneIdle();
    while (this.open < this.cap && this.waiters.length > 0) {
      this.open++;
      this.noteHeld();
      this.waiters.shift()!.grant();
    }
  }

  get hasWaiters(): boolean {
    return this.waiters.length > 0;
  }

  /** Wait for a slot. Returns a release function that is safe to call twice. */
  async acquire(stop?: AbortSignal): Promise<() => void> {
    this.setCap(readCap() ?? DEFAULT_HEALTH_CHECK_CONNECTION_CAP);
    if (stop?.aborted) throw new Error('Connection stopped');
    if (this.open < this.cap) {
      this.open++;
      this.noteHeld();
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          grant: () => { stop?.removeEventListener('abort', onAbort); resolve(); },
          cancel: () => { stop?.removeEventListener('abort', onAbort); reject(new Error('Connection stopped')); },
        };
        const onAbort = () => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          waiter.cancel();
        };
        this.waiters.push(waiter);
        stop?.addEventListener('abort', onAbort, { once: true });
        if (stop?.aborted) onAbort();
        this.evictOneIdle();
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseSlot();
    };
  }

  /** Register an idle pooled socket that may be closed to free its slot. */
  registerIdle(evict: () => void): () => void {
    this.idle.add(evict);
    return () => { this.idle.delete(evict); };
  }

  private releaseSlot(): void {
    if (this.open <= this.cap && this.waiters.length > 0) {
      this.waiters.shift()!.grant(); // hand the slot straight to the next waiter
    } else {
      this.open--;
    }
  }

  private evictOneIdle(): void {
    const evict = this.idle.values().next().value;
    if (evict) {
      this.idle.delete(evict);
      evict();
    }
  }
}

let readCap: () => number | undefined = () => DEFAULT_HEALTH_CHECK_CONNECTION_CAP;

/**
 * Bind the total health-check connection cap (the "Max Total Connections" setting,
 * `healthChecks.maxTotalConnections`, 1-100). The reader is called on every new
 * connection, a Play-time check's or Unscramble's alike, so the setting applies
 * to every one without a caller setting it first. Bound once, where the config loads.
 */
export function bindHealthCheckConnectionCap(read: () => number | undefined): void {
  readCap = read;
}

/** The most connections Codename: Kaiju's own checks hold at once, as the limiter applies it (the built-in AltMount gets
 *  the rest of the plan, altmountSetup.ts). */
export function healthCheckConnectionCap(): number {
  return capOf(readCap() ?? DEFAULT_HEALTH_CHECK_CONNECTION_CAP);
}

const limiter = new ConnectionLimiter();

/**
 * Keep the most health-check connections held at once (every check's, Unscramble's too, idle pooled ones included: the
 * limiter's count) from now until `close()`, which gives that peak and the cap (so a cap can start
 * from what the checks really use). Measuring only: it changes no slot.
 */
export function connectionPeak(): { close: () => { peak: number; cap: number } } {
  const w = limiter.peakWindow();
  return { close: () => ({ peak: w.close(), cap: healthCheckConnectionCap() }) };
}

let readVerifyTlsCertificates: () => boolean = () => true;

/**
 * Bind the "Verify TLS Certificates" setting (default on). The reader is
 * called on every new connection, so a changed setting applies right away.
 */
export function bindVerifyTlsCertificates(read: () => boolean): void {
  readVerifyTlsCertificates = read;
}

/** TLS options for an NNTP connection, with certificate checking per the setting. */
export function tlsConnectOptions(host: string, port: number): tls.ConnectionOptions {
  return { host, port, rejectUnauthorized: readVerifyTlsCertificates() };
}

/**
 * Turn an invalid-certificate error into one that says what failed and names
 * the setting that controls it. Other errors are returned unchanged.
 */
export function describeTlsError(err: Error, host: string, port: number): Error {
  if (!isCertificateError(err)) return err;
  return new Error(
    `TLS certificate check failed for ${host}:${port}: ${err.message}. ` +
    `Fix the server's certificate, or turn off "Verify TLS Certificates" in Health Checks settings if you trust this server.`,
    { cause: err },
  );
}

const CERTIFICATE_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function isCertificateError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && CERTIFICATE_ERROR_CODES.has(code);
}

/**
 * A greeting alone doesn't show that Codename: Kaiju may read: real providers greet anyone, then answer 480 ("authentication
 * required") to every read until AUTHINFO. So where Codename: Kaiju must know without reading an article, a connection with
 * no login reads once, the health check's own STAT, for an article no server holds: only an answer about the article
 * (223 or 430) shows the server serves without a login. Save and test
 * (usenetLoginTest.ts) and Status's provider check (`proveRead`) ask it. A health check doesn't: its own STATs show it,
 * and articleChecker.ts reads a 480 there as a login the server needs, not a missing article.
 */
export const NO_LOGIN_READ = 'STAT <codename-kaiju-no-login-read@invalid>';

/** A server that wants a login Codename: Kaiju doesn't send, in words (Status shows it as "Login failed"). */
export const NEEDS_LOGIN = 'the server needs a login: it asks for a username and password';

/** The answer to NO_LOGIN_READ: the server `reads` without a login, `needs-login` (480), or `refused` the read. */
export function noLoginAnswer(line: string): 'reads' | 'needs-login' | 'refused' {
  const code = line.slice(0, 3);
  if (code === '223' || code === '430') return 'reads';
  return code === '480' ? 'needs-login' : 'refused';
}

/**
 * Connect to Usenet and authenticate. Waits for a slot under the total
 * health-check connection cap; the slot is freed when the socket closes.
 * `proveRead`: with no login, read once (NO_LOGIN_READ) before the connection counts as working.
 */
export async function connectToUsenet(provider: NntpProvider, stop?: AbortSignal, { proveRead = false } = {}): Promise<NntpSocket> {
  const release = await limiter.acquire(stop);
  return openInSlot(provider, release, stop, proveRead);
}

/** Each open connection's slot under the cap: its release, and the 'close' listener that calls it. */
const slots = new WeakMap<NntpSocket, { release: () => void; onClose: () => void }>();

/** Open a connection in a slot already held: the slot is freed when it closes, or now when it can't be opened. */
async function openInSlot(provider: NntpProvider, release: () => void, stop: AbortSignal | undefined, proveRead: boolean): Promise<NntpSocket> {
  let socket: NntpSocket;
  try {
    socket = await openAuthenticatedSocket(provider, stop, proveRead);
  } catch (err) {
    release();
    throw err;
  }
  if (socket.destroyed) {
    release();
    return socket;
  }
  const onClose = () => { slots.delete(socket); release(); };
  slots.set(socket, { release, onClose });
  socket.once('close', onClose);
  return socket;
}

/**
 * Close `socket` and open a new connection to `provider` in its slot: the slot is never given up, so no one
 * waiting for one takes it, and the caller never waits for a slot. A socket that already closed has no slot left: the
 * new connection then waits for one, as connectToUsenet's does.
 */
export async function reconnectToUsenet(provider: NntpProvider, socket: NntpSocket, stop?: AbortSignal): Promise<NntpSocket> {
  const slot = slots.get(socket);
  if (slot) {
    slots.delete(socket);
    socket.removeListener('close', slot.onClose);
  }
  socket.destroy();
  if (!slot) return connectToUsenet(provider, stop);
  if (stop?.aborted) { slot.release(); throw new Error('Connection stopped'); }
  return openInSlot(provider, slot.release, stop, false);
}

/**
 * Close a healthy connection politely: send QUIT and our FIN, then wait for
 * the server to close its side. The slot is freed on 'close', which only
 * fires after the server has seen us go, so the provider never counts the
 * old and the next connection at the same time. Falls back to destroy.
 */
export function closeGracefully(socket: NntpSocket, timeoutMs = 2000): void {
  if (socket.destroyed) return;
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => socket.destroy(), timeoutMs);
  timer.unref?.();
  socket.once('close', () => clearTimeout(timer));
  socket.on('error', () => socket.destroy());
  socket.resume(); // drain the server's QUIT reply so its FIN is read
  socket.end('QUIT\r\n');
}

function openAuthenticatedSocket(provider: NntpProvider, stop: AbortSignal | undefined, proveRead: boolean): Promise<NntpSocket> {
  return new Promise((resolve, reject) => {
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved && socket) {
        resolved = true;
        socket.destroy();
        reject(new Error('Connection timeout'));
      }
    }, 10000);

    let buffer = '';
    /** No login to send: NO_LOGIN_READ was sent after the greeting, and its answer decides. */
    let reading = false;

    const socket = provider.useTLS
      ? tls.connect(tlsConnectOptions(provider.host, provider.port))
      : net.connect({ host: provider.host, port: provider.port });
    socket.setNoDelay(true);

    const cleanup = () => {
      clearTimeout(timeout);
      stop?.removeEventListener('abort', abortHandler);
      socket.removeListener('data', dataHandler);
      socket.removeListener('error', errorHandler);
      socket.removeListener('close', closeHandler);
      socket.removeListener('end', endHandler);
    };

    const dataHandler = (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split('\r\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (reading) {
          if (resolved) return;
          resolved = true;
          cleanup();
          const answer = noLoginAnswer(line);
          if (answer === 'reads') return resolve(socket);
          socket.destroy();
          return reject(new Error(answer === 'needs-login'
            ? NEEDS_LOGIN
            : `the server refused a read without a username and password ("${line.trim()}")`));
        }
        // Server greeting
        if (line.startsWith('200') || line.startsWith('201')) {
          if (provider.username && provider.password) {
            socket.write(`AUTHINFO USER ${provider.username}\r\n`);
          } else if (proveRead) {
            reading = true;
            socket.write(`${NO_LOGIN_READ}\r\n`);
          } else if (!resolved) {
            resolved = true;
            cleanup();
            resolve(socket);
          }
        }
        // Username accepted
        else if (line.startsWith('381')) {
          socket.write(`AUTHINFO PASS ${provider.password}\r\n`);
        }
        // Authentication successful
        else if (line.startsWith('281')) {
          if (!resolved) {
            resolved = true;
            cleanup();
            resolve(socket);
          }
        }
        // Authentication failed
        else if (line.startsWith('481') || line.startsWith('482')) {
          if (!resolved) {
            resolved = true;
            cleanup();
            socket.destroy();
            reject(new Error('Authentication failed'));
          }
        }
      }
    };

    const errorHandler = (error: Error) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        reject(describeTlsError(error, provider.host, provider.port));
      }
    };

    const closeHandler = () => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        socket.destroy();
        reject(new Error('Connection closed by server'));
      }
    };

    const endHandler = () => {
      closeHandler();
    };

    const abortHandler = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      socket.destroy();
      reject(new Error('Connection stopped'));
    };

    socket.on('data', dataHandler);
    socket.on('error', errorHandler);
    socket.on('close', closeHandler);
    socket.on('end', endHandler);
    if (stop?.aborted) abortHandler();
    else stop?.addEventListener('abort', abortHandler, { once: true });
  });
}

/**
 * NNTP Connection Pool — reuses authenticated sockets within a batch
 * to avoid repeated TLS handshakes across multiple NZB health checks.
 */
export class NntpConnectionPool {
  private pools = new Map<string, NntpSocket[]>();
  private unregisterIdle = new Map<NntpSocket, () => void>();
  /** Sockets handed out and not yet given back. */
  private inUse = new Set<NntpSocket>();
  private isStopped = false;
  private stopController = new AbortController();

  private key(provider: { host: string; port: number; username: string }): string {
    return `${provider.host}:${provider.port}:${provider.username}`;
  }

  /** stop() was called: the work this pool served was stopped, not answered. */
  get stopped(): boolean { return this.isStopped; }

  async acquire(provider: NntpProvider): Promise<NntpSocket> {
    if (this.stopped) throw new Error('Connection pool stopped');
    const k = this.key(provider);
    const stack = this.pools.get(k);
    while (stack && stack.length > 0) {
      const socket = stack.pop()!;
      this.unregisterIdle.get(socket)?.();
      this.unregisterIdle.delete(socket);
      // Verify the socket is still alive
      if (!socket.destroyed && socket.writable) {
        return this.handOut(socket);
      }
      // Socket is dead, try the next one or create new
      try { socket.destroy(); } catch {}
    }
    const socket = await connectToUsenet(provider, this.stopController.signal);
    // Stopped while connecting: nobody is waiting for this one.
    if (this.stopped) { socket.destroy(); throw new Error('Connection pool stopped'); }
    return this.handOut(socket);
  }

  /**
   * Close `socket`, one this pool handed out, and hand out a new connection to `provider` in its slot under the cap
   * (reconnectToUsenet): its caller asks again on another connection without waiting behind anyone for a slot.
   */
  async replace(provider: NntpProvider, socket: NntpSocket): Promise<NntpSocket> {
    this.inUse.delete(socket);
    if (this.stopped) { socket.destroy(); throw new Error('Connection pool stopped'); }
    const fresh = await reconnectToUsenet(provider, socket, this.stopController.signal);
    if (this.stopped) { fresh.destroy(); throw new Error('Connection pool stopped'); }
    return this.handOut(fresh);
  }

  /** A socket its caller destroys without giving it back stays listed until the pool ends: destroying it twice is harmless. */
  private handOut(socket: NntpSocket): NntpSocket {
    this.inUse.add(socket);
    return socket;
  }

  /**
   * Stop the work this pool serves (a Walk that ended): close every connection now, the ones mid-read
   * too, and open no more. A read under way fails; its caller's answer is not wanted.
   */
  stop(): void {
    if (this.stopped) return;
    this.isStopped = true;
    this.stopController.abort();
    for (const socket of this.inUse) socket.destroy();
    this.inUse.clear();
    this.destroyAll();
  }

  release(provider: { host: string; port: number; username: string }, socket: NntpSocket): void {
    this.inUse.delete(socket);
    // Someone is waiting for a slot under the cap: close instead of parking.
    if (socket.destroyed || !socket.writable || this.isStopped) {
      try { socket.destroy(); } catch {}
      return;
    }
    if (limiter.hasWaiters) {
      closeGracefully(socket);
      return;
    }
    const k = this.key(provider);
    let stack = this.pools.get(k);
    if (!stack) {
      stack = [];
      this.pools.set(k, stack);
    }
    stack.push(socket);
    const parked = stack;
    this.unregisterIdle.set(socket, limiter.registerIdle(() => {
      this.unregisterIdle.delete(socket);
      const i = parked.indexOf(socket);
      if (i >= 0) parked.splice(i, 1);
      closeGracefully(socket);
    }));
  }

  destroyAll(): void {
    for (const unregister of this.unregisterIdle.values()) unregister();
    this.unregisterIdle.clear();
    for (const [, stack] of this.pools) {
      for (const socket of stack) {
        closeGracefully(socket);
      }
    }
    this.pools.clear();
  }
}
