/**
 * "Forgot your login?": a locked-out viewer proves they own this
 * Codename: Kaiju and sets a new login (or turns sign-in off). The settings are never touched. Three proofs:
 *   - the recovery key, shown once when a login is made (stored hashed, src/auth/auth.ts);
 *   - the password of any Usenet provider Codename: Kaiju holds (main or block/backup, switched on or not);
 *   - the last resort: a one-time code Codename: Kaiju writes to config/reset-code.txt and its log, valid 15 minutes and once,
 *     so it only works for someone who can open the config folder. A new press replaces it.
 * Wrong answers are said in words, with no limit on tries.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { CONFIG_DIR, normaliseCode, randomCode, recoveryKeyMatches } from './auth.js';

export const RESET_CODE_FILE = path.join(CONFIG_DIR, 'reset-code.txt');
/** How long a one-time code works. */
export const CODE_LIFETIME_MS = 15 * 60_000;

export type ProofKind = 'recovery-key' | 'provider-password' | 'code';
export interface Proof { kind: ProofKind; value: string }
export type ProofCheck = { ok: true } | { ok: false; status: 403; error: string };

interface RecoveryDeps {
  /** Every password of every Usenet provider Codename: Kaiju holds. */
  providerPasswords: () => string[];
  now?: () => number;
  log?: (line: string) => void;
}

const digest = (v: string) => crypto.createHash('sha256').update(v).digest();
const same = (a: string, b: string) => crypto.timingSafeEqual(digest(a), digest(b));

export function createRecovery(deps: RecoveryDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.warn(line));
  let code: { value: string; expiresAt: number } | null = null;

  const voidCode = () => {
    code = null;
    fs.rmSync(RESET_CODE_FILE, { force: true });
  };

  return {
    /** What the sign-in page may offer: the provider password only when a provider has one. */
    offers: () => ({ providerPassword: deps.providerPasswords().some(Boolean) }),

    /** "Lost both?": a new one-time code in config/reset-code.txt and the log; it replaces any earlier one. */
    issueCode(): void {
      const value = randomCode(2, 4);
      code = { value: normaliseCode(value), expiresAt: now() + CODE_LIFETIME_MS };
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(RESET_CODE_FILE, [
        `Codename: Kaiju login reset code: ${value}`,
        '',
        'Type it on the sign-in page ("Forgot your login?", then "Lost both?") to set a new login.',
        `It works once, until ${new Date(code.expiresAt).toISOString()} (15 minutes). Your settings stay as they are.`,
        '',
      ].join('\n'));
      log(`🔑 Login reset code: ${value} (works once, for 15 minutes; also in config/reset-code.txt)`);
    },

    /** Whether the proof is right; a wrong one is said in words. */
    async check(proof: Proof): Promise<ProofCheck> {
      const typed = typeof proof?.value === 'string' ? proof.value : '';
      if (proof?.kind === 'code') {
        if (!code) return { ok: false, status: 403, error: 'No code is waiting. Press "Lost both?" for a new one.' };
        if (now() > code.expiresAt) {
          voidCode();
          return { ok: false, status: 403, error: 'That code ran out: a code works for 15 minutes. Press "Lost both?" for a new one.' };
        }
        if (same(normaliseCode(typed), code.value)) return { ok: true };
        return { ok: false, status: 403, error: 'That isn\'t the code in config/reset-code.txt.' };
      }
      if (proof?.kind !== 'recovery-key' && proof?.kind !== 'provider-password') {
        return { ok: false, status: 403, error: 'Choose how to prove this copy of Codename: Kaiju is yours.' };
      }
      const right = proof.kind === 'recovery-key'
        ? await recoveryKeyMatches(typed)
        : !!typed && deps.providerPasswords().some(p => !!p && same(typed, p));
      if (right) return { ok: true };
      const what = proof.kind === 'recovery-key' ? 'That isn\'t the recovery key.' : 'That isn\'t the password of any Usenet provider Codename: Kaiju holds.';
      return { ok: false, status: 403, error: what };
    },

    /** After a reset made with this proof: a code works once. */
    used(proof: Proof): void {
      if (proof.kind === 'code') voidCode();
    },
  };
}

export type Recovery = ReturnType<typeof createRecovery>;
