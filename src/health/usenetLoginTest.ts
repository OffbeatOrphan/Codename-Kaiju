/**
 * Logs in to a Usenet provider once and says what happened in words, for the provider form's Save and test.
 * It opens one connection outside the health checks' connection cap, reads the greeting, sends AUTHINFO when a
 * username is given, and closes. With no username it reads once (NO_LOGIN_READ), since most servers greet anyone and
 * refuse every read until a login. TLS certificates are checked per "Verify TLS certificates".
 * While the Distributor is in use it makes the login instead, inside the plan: nothing else talks to the provider.
 */

import * as net from 'net';
import * as tls from 'tls';
import { distributor } from '../distributor/index.js';
import { NO_LOGIN_READ, noLoginAnswer, tlsConnectOptions } from './nntpConnection.js';

export interface UsenetLogin {
  host: string; port: number; useTLS: boolean; username: string; password: string;
  /** "Verify TLS certificates" as the form has it; the saved setting when left out. */
  verifyTlsCertificates?: boolean;
}
export interface LoginResult {
  ok: boolean; message: string;
  /** The server rejected the username or password (481, 482, not for connections in use), or wants one and has none: the same login fails again. */
  rejected?: boolean;
  /** Rejected in words that name no wrong or failed login, so it may be "still in use" in this provider's own words. */
  unclear?: boolean;
}

const TIMEOUT_MS = 10_000;
/** A 481 or 482 that speaks of connections in use, as some providers send it, is no wrong password. "Too many failed
 * logins" must not match: the start-up check tries these again. */
const OUT_OF_CONNECTIONS = /\bconnections\b|\bconnection limit\b|\bthreads\b/i;

/** A 481 or 482 that says the login is wrong or failed: sending it again could lock the account. */
const WRONG_LOGIN = /fail|wrong|invalid|incorrect|password|credential/i;

const CERTIFICATE_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** A socket error in words, naming what to check. */
function describe(err: NodeJS.ErrnoException, s: UsenetLogin): string {
  const where = `${s.host}:${s.port}`;
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return `No server called ${s.host} was found. Check the server address.`;
  if (err.code === 'ECONNREFUSED') return `Nothing answered at ${where}. Check the server address and port.`;
  if (err.code === 'ECONNRESET') return `${where} closed the connection. Check the port and whether TLS should be on.`;
  if (err.code && CERTIFICATE_CODES.has(err.code)) {
    return `The server's TLS certificate failed the check (${err.message}). Check the server address; if you trust this server, turn off "Verify TLS certificates" under Advanced on the Usenet page.`;
  }
  if (/wrong version number|packet length too long|unknown protocol/i.test(err.message)) {
    return `${where} doesn't speak TLS. Turn TLS off for this port, or use the provider's TLS port (usually 563).`;
  }
  return `Couldn't connect to ${where}: ${err.message}`;
}

const NEEDS_A_LOGIN = 'This server needs a login: enter the username and password from your provider\'s welcome email.';

async function testThroughDistributor(s: UsenetLogin): Promise<LoginResult> {
  const { ok, code, message } = await distributor.loginTest({ id: '', name: s.host, enabled: true, type: 'pool', ...s });
  if (ok) return { ok, message: 'Connected' };
  if (code === undefined) return { ok, message: `Codename: Kaiju couldn't test the login: ${message.replace(/\bDistributor\b/g, 'Yamata Reactor')}.` };
  if (code === 0) return { ok, message: `Couldn't log in to the server (${message}). Check the server address, port and TLS.` };
  if (code === 480) return { ok, rejected: true, message: NEEDS_A_LOGIN };
  if ((code === 481 || code === 482) && !OUT_OF_CONNECTIONS.test(message)) {
    return { ok, rejected: true, unclear: !WRONG_LOGIN.test(message), message: 'Login failed: the server rejected the username or password. Check both.' };
  }
  return { ok, message: `Login failed: the server refused this account (${message}). It may be out of connections or not active.` };
}

export function testUsenetLogin(s: UsenetLogin): Promise<LoginResult> {
  if (distributor.inUse()) return testThroughDistributor(s);
  return new Promise(resolve => {
    let done = false;
    let stage: 'greeting' | 'read' | 'user' | 'pass' = 'greeting';
    let buffer = '';
    const socket: net.Socket = s.useTLS ? tls.connect({ ...tlsConnectOptions(s.host, s.port), ...(s.verifyTlsCertificates === undefined ? {} : { rejectUnauthorized: s.verifyTlsCertificates }) }) : net.connect({ host: s.host, port: s.port });
    const finish = (r: LoginResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (r.ok && socket.writable) socket.end('QUIT\r\n'); else socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, message: `${s.host}:${s.port} didn't answer within ${TIMEOUT_MS / 1000} seconds. Check the server address, port and TLS.` }), TIMEOUT_MS);

    socket.on('data', (data: Buffer) => {
      buffer += data.toString('latin1');
      const lines = buffer.split('\r\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const code = line.slice(0, 3);
        if (stage === 'greeting') {
          if (code !== '200' && code !== '201') return finish({ ok: false, message: `The server refused the connection: "${line.trim()}".` });
          stage = s.username ? 'user' : 'read';
          socket.write(s.username ? `AUTHINFO USER ${s.username}\r\n` : `${NO_LOGIN_READ}\r\n`);
        } else if (stage === 'read') {
          const answer = noLoginAnswer(line);
          if (answer === 'reads') return finish({ ok: true, message: 'Connected (the server asked for no login)' });
          return finish({ ok: false, rejected: answer === 'needs-login', message: answer === 'needs-login'
            ? NEEDS_A_LOGIN
            : `The server refused to serve without a login ("${line.trim()}"). Enter the username and password from your provider's welcome email.` });
        } else if (code === '281') {
          return finish({ ok: true, message: 'Connected' });
        } else if (code === '381' && stage === 'user') {
          stage = 'pass';
          socket.write(`AUTHINFO PASS ${s.password}\r\n`);
        } else if ((code === '481' || code === '482') && !OUT_OF_CONNECTIONS.test(line)) {
          return finish({ ok: false, rejected: true, unclear: !WRONG_LOGIN.test(line), message: stage === 'pass'
            ? 'Login failed: the server rejected the password. Check the username and password.'
            : 'Login failed: the server rejected the username.' });
        } else if (code === '502' || code === '481' || code === '482') {
          return finish({ ok: false, message: `Login failed: the server refused this account ("${line.trim()}"). It may be out of connections or not active.` });
        } else {
          return finish({ ok: false, message: `Login failed: the server answered "${line.trim()}".` });
        }
      }
    });
    socket.on('error', (err: NodeJS.ErrnoException) => finish({ ok: false, message: describe(err, s) }));
    socket.on('close', () => finish({ ok: false, message: `${s.host}:${s.port} closed the connection before the login finished. Check the port and whether TLS should be on.` }));
  });
}
