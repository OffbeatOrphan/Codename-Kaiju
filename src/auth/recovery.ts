/**
 * "Forgot your login?": a locked-out viewer proves they own this
 * Codename: Kaiju and sets a new login. The settings are never touched. Three proofs:
 *   - the recovery key, shown once when a login is made (stored hashed, src/auth/auth.ts);
 *   - the password of any Usenet provider Codename: Kaiju holds (main or block/backup, switched on or not);
 *   - the last resort: a one-time code Codename: Kaiju writes to config/reset-code.txt alone (readable by its user), valid 15 minutes and once,
 *     so it only works for someone who can open the config folder. A press while one waits keeps it.
 * Wrong answers are said in words, and wait as wrong passwords do (src/auth/guesses.ts).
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
export type ProofCheck = { ok: true } | { ok: false; status: 403; error: string; /** A wrong answer, not one there was nothing to check against. */ guess: boolean };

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
  let code: { value: string; /** As written in the file. */ shown: string; expiresAt: number } | null = null;

  const voidCode = () => {
    code = null;
    fs.rmSync(RESET_CODE_FILE, { force: true });
  };

  return {
    /** What the sign-in page may offer: the provider password only when a provider has one. */
    offers: () => ({ providerPassword: deps.providerPasswords().some(Boolean) }),

    /**
     * "Lost both?": a one-time code in config/reset-code.txt, never in the log. Pressed while a code waits, it keeps that
     * code and its end (so no one can spoil the owner's code, or make one last longer), and writes its file again if it
     * was taken away. Once a code has run out, or was used, a press makes a new one.
     */
    issueCode(): void {
      if (code && now() > code.expiresAt) voidCode();
      const kept = code;
      const value = kept?.shown ?? randomCode(2, 4);
      code = kept ?? { value: normaliseCode(value), shown: value, expiresAt: now() + CODE_LIFETIME_MS };
      if (kept && fs.existsSync(RESET_CODE_FILE)) return;
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.rmSync(RESET_CODE_FILE, { force: true }); // an earlier one keeps its own permissions otherwise
      fs.writeFileSync(RESET_CODE_FILE, [
        `Codename: Kaiju login reset code: ${value}`,
        '',
        'Type it on the sign-in page ("Forgot your login?", then "Lost both?") to set a new login.',
        `It works once, until ${new Date(code.expiresAt).toISOString()} (15 minutes). Your settings stay as they are.`,
        '',
      ].join('\n'), { mode: 0o600 });
      log('🔑 A login reset code was asked for: it is in config/reset-code.txt (works once, for 15 minutes)');
    },

    /** Whether the proof is right; a wrong one is said in words. */
    async check(proof: Proof): Promise<ProofCheck> {
      const typed = typeof proof?.value === 'string' ? proof.value : '';
      if (proof?.kind === 'code') {
        if (!code) return { ok: false, status: 403, error: 'No code is waiting. Press "Lost both?" for a new one.', guess: false };
        if (now() > code.expiresAt) {
          voidCode();
          return { ok: false, status: 403, error: 'That code ran out: a code works for 15 minutes. Press "Lost both?" for a new one.', guess: false };
        }
        if (same(normaliseCode(typed), code.value)) return { ok: true };
        return { ok: false, status: 403, error: 'That isn\'t the code in config/reset-code.txt.', guess: true };
      }
      if (proof?.kind !== 'recovery-key' && proof?.kind !== 'provider-password') {
        return { ok: false, status: 403, error: 'Choose how to prove this copy of Codename: Kaiju is yours.', guess: false };
      }
      const right = proof.kind === 'recovery-key'
        ? await recoveryKeyMatches(typed)
        : !!typed && deps.providerPasswords().some(p => !!p && same(typed, p));
      if (right) return { ok: true };
      const what = proof.kind === 'recovery-key' ? 'That isn\'t the recovery key.' : 'That isn\'t the password of any Usenet provider Codename: Kaiju holds.';
      return { ok: false, status: 403, error: what, guess: true };
    },

    /** After a reset made with this proof: a code works once. */
    used(proof: Proof): void {
      if (proof.kind === 'code') voidCode();
    },
  };
}

export type Recovery = ReturnType<typeof createRecovery>;
