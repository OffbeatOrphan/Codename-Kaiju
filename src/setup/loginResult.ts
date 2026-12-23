/**
 * What the Yamata Reactor's or the Distributor's answer to a login test means, in words, for the provider form's Save and test
 * and the start-up check.
 */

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

/** A 481 or 482 that speaks of connections in use, as some providers send it, is no wrong password. "Too many failed
 * logins" must not match: the start-up check tries these again. */
export const OUT_OF_CONNECTIONS = /\bconnections\b|\bconnection limit\b|\bthreads\b/i;

/** A 481 or 482 that says the login is wrong or failed: sending it again could lock the account. */
export const WRONG_LOGIN = /fail|wrong|invalid|incorrect|password|credential/i;

export const NEEDS_A_LOGIN = 'This server needs a login: enter the username and password from your provider\'s welcome email.';

/** `code`: the provider's own number, 0 when it was not reached, none when the login was not tried. */
export function loginResult({ ok, code, message }: { ok: boolean; code?: number; message: string }): LoginResult {
  if (ok) return { ok, message: 'Connected' };
  if (code === undefined) return { ok, message: `Codename: Kaiju couldn't test the login: ${message.replace(/\bDistributor\b/g, 'Yamata Reactor')}.` };
  if (code === 0) return { ok, message: `Couldn't log in to the server (${message}). Check the server address, port and TLS.` };
  if (code === 480) return { ok, rejected: true, message: NEEDS_A_LOGIN };
  if ((code === 481 || code === 482) && !OUT_OF_CONNECTIONS.test(message)) {
    return { ok, rejected: true, unclear: !WRONG_LOGIN.test(message), message: 'Login failed: the server rejected the username or password. Check both.' };
  }
  return { ok, message: `Login failed: the server refused this account (${message}). It may be out of connections or not active.` };
}
