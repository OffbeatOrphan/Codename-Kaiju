/**
 * Logs in to a Usenet provider once and says what happened in words, for the provider form's Save and test and the
 * start-up check. The Backend makes the login, inside the plan: nothing else talks to the provider.
 */

import { getActiveBackend } from '../backends/index.js';
import { loginResult, type LoginResult, type UsenetLogin } from '../setup/loginResult.js';

export type { LoginResult, UsenetLogin };

export async function testUsenetLogin(s: UsenetLogin): Promise<LoginResult> {
  const backend = getActiveBackend();
  if (!backend.loginTest) return loginResult({ ok: false, message: `${backend.label} has no login test` });
  return loginResult(await backend.loginTest(s));
}
