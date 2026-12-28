/**
 * Logs in to a Usenet provider once through the active Backend (the Yamata Reactor) and translates the answer into
 * user-facing words, for both the provider form's Save and test and the start-up check.
 */

import { getActiveBackend } from '../backends/index.js';
import { config } from '../config/index.js';
import { loginResult, type LoginResult, type UsenetLogin } from './loginResult.js';

export type { LoginResult, UsenetLogin };

export async function testProviderLogin(s: UsenetLogin): Promise<LoginResult> {
  const backend = getActiveBackend();
  if (!backend.loginTest) return loginResult({ ok: false, message: `the ${backend.label} has no login test` });
  return loginResult(await backend.loginTest({
    ...s,
    verifyTlsCertificates: s.verifyTlsCertificates ?? (config.healthChecks?.verifyTlsCertificates !== false),
  }));
}
