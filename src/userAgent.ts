/**
 * The one User-Agent Codename: Kaiju sends: its own name and Version (src/version.ts) on every request it makes (indexers, NZB grabs,
 * title lookups, the rest). The env var CODENAME_KAIJU_USER_AGENT replaces it. There is no setting.
 */
import { CODENAME_KAIJU_VERSION } from './version.js';

/** Codename: Kaiju's own User-Agent. */
export const DEFAULT_USER_AGENT = `Codename-Kaiju/${CODENAME_KAIJU_VERSION}`;

/** The User-Agent of every request Codename: Kaiju makes, read afresh so the env override always applies. */
export function userAgent(): string {
  return process.env.CODENAME_KAIJU_USER_AGENT || DEFAULT_USER_AGENT;
}
