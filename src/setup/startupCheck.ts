/**
 * Codename: Kaiju's start-up check: each time Codename: Kaiju starts, it says in a file in its settings
 * folder whether it really works, so the helper on the computer can check an update without anything new listening on
 * the network. It uses the checks the Usenet page runs (AltMount's reachability check, the provider's Save and test
 * login) and never searches an indexer or plays a title.
 *
 * `config/startup-check.json`, read by the helper only as data:
 *   version         Codename: Kaiju's own Version (src/version.ts)
 *   startedAt       when this start began; checkedAt, when the file was last written
 *   altmount        "reached" or "not reached"; altmountDetail, what went wrong, in words
 *   provider        "logged in", "failed" or "not set up" (not set up is a pass); providerDetail, the login's answer
 *   config          "lost" when config.json or users.json can't be read, or config.json was emptied; configDetail, in words.
 *                   Left out when all is well.
 *                   The provider is then "failed", never "not set up": a helper from before this field reads only that
 *
 * An earlier start's file is removed before Codename: Kaiju listens, so a file there always stands for this start. Compose
 * starts AltMount beside Codename: Kaiju, and the built-in AltMount takes Codename: Kaiju's streams only once Codename: Kaiju has set it
 * up, so AltMount is asked again (after 1 s, then twice as long each time, at most 15 s apart) until it is reached or
 * for ATTEMPT_FOR_MS; the file is rewritten after each try. The provider is tried again the same way (a short
 * network fault, or a provider still counting the old AltMount's connections, must not undo a good update), except a
 * username or password it rejected, which is sent once; or once more after REJECTED_AGAIN_MS, when its words do not say
 * that the login is wrong ("481 Already logged in"). No more than that: a provider could lock the account. So "failed"
 * can still become "logged in". The file is written whole or not at all (a new file renamed over the old), and a failed
 * write is said in the log, never ending Codename: Kaiju.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { LoginResult, UsenetLogin } from './loginResult.js';
import { replaceFile } from '../utils/replaceFile.js';

export const STARTUP_CHECK_FILE_NAME = 'startup-check.json';
/** How long AltMount and the provider are asked again after a start: past the helper's own wait (about 3 minutes). */
export const ATTEMPT_FOR_MS = 5 * 60_000;
/** Time for a provider to let go of the old AltMount's connections, within the helper's wait. */
const REJECTED_AGAIN_MS = 60_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;

export type StartupBackendId = 'altmount' | 'kaiju';

export interface StartupBackendCheckResult {
  ok: boolean;
  message: string;
}

export interface ReactorHealthLike {
  configured: boolean;
  open: number;
  loginError?: string;
}

export interface StartupCheckFile {
  version: string;
  startedAt: string;
  checkedAt: string;
  altmount: 'reached' | 'not reached';
  altmountDetail?: string;
  provider: 'logged in' | 'failed' | 'not set up';
  providerDetail?: string;
  config?: 'lost';
  configDetail?: string;
}

export interface StartupCheckDeps {
  /** Codename: Kaiju's settings folder. */
  configDir: string;
  version: string;
  /** The Backend serves video over its own socket (`socketStream`): then `reactor` is probed and `altmount: 'reached'` is kept for installer compatibility. */
  reactorServes?: boolean;
  /** Why Codename: Kaiju does not have its settings, in words, or null when it has them. */
  settingsLost: () => string | null;
  /** AltMount's reachability check, as the Usenet page's status line asks it. */
  altmount?: () => Promise<StartupBackendCheckResult>;
  /** Yamata Reactor readiness check used when `reactorServes` (no AltMount container). */
  reactor?: () => Promise<StartupBackendCheckResult>;
  /** Codename: Kaiju's provider as a login, or null when none is set up. */
  providerLogin: () => UsenetLogin | null;
  /** The Usenet page's Save and test login. */
  testLogin: (login: UsenetLogin) => Promise<LoginResult>;
}

const words = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Maps any engine readiness check to startup-check.json's `altmount` compatibility field for the helper. */
export function startupBackendFields(
  check: StartupBackendCheckResult,
): Pick<StartupCheckFile, 'altmount' | 'altmountDetail'> {
  return check.ok
    ? { altmount: 'reached' }
    : { altmount: 'not reached', altmountDetail: check.message };
}

/** Checks whether the Yamata Reactor answers its health probe (with or without a saved provider). */
export async function checkYamataReactorReadiness(
  probeHealth: () => Promise<ReactorHealthLike | null>,
): Promise<StartupBackendCheckResult> {
  try {
    const health = await probeHealth();
    if (health) return { ok: true, message: 'Yamata Reactor is ready.' };
    return { ok: false, message: 'Codename: Kaiju could not reach the Yamata Reactor.' };
  } catch (err) {
    return { ok: false, message: `Codename: Kaiju could not reach the Yamata Reactor: ${words(err)}` };
  }
}

/** Removes an earlier start's file at once, then checks and writes in the background. Never throws. */
export function startStartupCheck(deps: StartupCheckDeps): Promise<void> {
  const file = path.join(deps.configDir, STARTUP_CHECK_FILE_NAME);
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    console.warn(`⚠️  Start-up check: an earlier start's ${STARTUP_CHECK_FILE_NAME} could not be removed: ${words(err)}`);
  }
  const startedAt = new Date();
  const isKaiju = deps.reactorServes === true;

  const askEngine = (): Promise<StartupBackendCheckResult> => {
    const probe = isKaiju ? (deps.reactor ?? deps.altmount) : deps.altmount;
    if (!probe) {
      return Promise.resolve({
        ok: false,
        message: isKaiju
          ? 'Codename: Kaiju could not reach the Yamata Reactor.'
          : 'Codename: Kaiju could not reach AltMount.',
      });
    }
    return probe().catch(err => ({ ok: false, message: words(err) }));
  };
  let rejectedBefore = false;
  /** One login: what the file says of it, whether it stands (no later try changes it), and when it may be tried again. */
  const tryProvider = async (): Promise<{ stands: boolean; notBefore: number; part: Pick<StartupCheckFile, 'provider' | 'providerDetail' | 'config' | 'configDetail'> }> => {
    const lost = deps.settingsLost();
    if (lost) return { stands: true, notBefore: 0, part: { config: 'lost', configDetail: lost, provider: 'failed', providerDetail: lost } };
    const login = deps.providerLogin();
    if (!login) return { stands: true, notBefore: 0, part: { provider: 'not set up' } };
    const r: LoginResult = await deps.testLogin(login).catch(err => ({ ok: false, message: words(err) }));
    const onceMore = r.rejected === true && r.unclear === true && !rejectedBefore;
    rejectedBefore ||= r.rejected === true;
    return { stands: r.ok || (r.rejected === true && !onceMore), notBefore: onceMore ? Date.now() + REJECTED_AGAIN_MS : 0, part: { provider: r.ok ? 'logged in' : 'failed', providerDetail: r.message } };
  };

  let writeFailed = '';
  const write = (content: StartupCheckFile) => {
    try {
      fs.mkdirSync(deps.configDir, { recursive: true });
      replaceFile(file, JSON.stringify(content, null, 2) + '\n', 0o600);
      writeFailed = '';
    } catch (err) {
      if (words(err) !== writeFailed) console.warn(`⚠️  Start-up check: ${STARTUP_CHECK_FILE_NAME} could not be written: ${words(err)}`);
      writeFailed = words(err);
    }
  };

  return (async () => {
    let wait = FIRST_RETRY_MS;
    let [engine, provider] = await Promise.all([askEngine(), tryProvider()]);
    for (;;) {
      const content: StartupCheckFile = {
        version: deps.version,
        startedAt: startedAt.toISOString(),
        checkedAt: new Date().toISOString(),
        ...startupBackendFields(engine),
        ...provider.part,
      };
      write(content);
      if ((engine.ok && provider.stands) || Date.now() - startedAt.getTime() >= ATTEMPT_FOR_MS) {
        const engineLabel = isKaiju ? 'Yamata Reactor' : 'AltMount';
        console.log(`🩺 Start-up check: ${engineLabel} ${content.altmount}, the Usenet provider ${content.provider}`);
        return;
      }
      await new Promise(r => setTimeout(r, wait).unref());
      wait = Math.min(MAX_RETRY_MS, wait * 2);
      [engine, provider] = await Promise.all([engine.ok ? engine : askEngine(), provider.stands || Date.now() < provider.notBefore ? provider : tryProvider()]);
    }
  })();
}
