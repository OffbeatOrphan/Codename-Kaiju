/** What the built-in AltMount's set-up and the Distributor both need to know, apart so that neither imports the other for it. */

/** True when Codename: Kaiju owns its AltMount (the compose file sets ALTMOUNT_BUILT_IN). */
export function isAltmountBuiltIn(): boolean {
  const v = (process.env.ALTMOUNT_BUILT_IN ?? '').toLowerCase();
  return v === 'true' || v === '1';
}

/** The plan's connections when Codename: Kaiju's provider names none (the Usenet form shows the same 20). */
export const DEFAULT_PLAN_CONNECTIONS = 20;
