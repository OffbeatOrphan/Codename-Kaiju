/**
 * The newest Version, as the Kaiju Version Helper found it:
 * `newest-version.json` in Codename: Kaiju's settings folder, written on an installed computer. Development and the tests' copies
 * have none, and then nothing is shown.
 *
 *   { "version": "0.1.2" or null, "notes": "…", "lookedAt": "<ISO time>", "place": "<address>" }
 *
 * The file is data from outside Codename: Kaiju, so no link is followed, its size has a limit, and a file of another form counts
 * as none. What it has besides is passed over, since a later Version may add to it. The notes are not signed, so they
 * are only ever shown as text.
 */

import fs from 'node:fs';

export interface NewestVersion {
  version: string;
  notes: string;
}

/** Past GitHub's longest notes (125,000 characters), each written as a six-byte JSON escape. */
const MAX_BYTES = 1024 * 1024;
/** The helper's sign of life, and where a helper Codename: Kaiju fetched is left for it, both in the settings folder. */
export const ALIVE_FILE = 'helper-alive';
export const NEW_HELPER = 'new-helper';
const NUMBER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-test\.(\d{1,9}))?$/;

/** A Version's number in its parts, a Test Version's below its Version's; null when it is not one. */
function parts(version: unknown): number[] | null {
  const m = typeof version === 'string' ? NUMBER.exec(version) : null;
  return m && [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? Infinity : Number(m[4])];
}

/** Whether `version` is a Version's number, or a Test Version's. */
export const isVersion = (version: unknown): version is string => parts(version) !== null;

/** Whether `a` is a higher number than `b`; false when either is not a Version's number. */
export function isNewer(a: unknown, b: unknown): boolean {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const at = x.findIndex((n, i) => n !== y[i]);
  return at >= 0 && x[at] > y[at];
}

/** A small JSON object in the settings folder, as data from outside Codename: Kaiju; {} for anything else. */
export function readJson(file: string, most = MAX_BYTES): Record<string, unknown> {
  let fd: number | undefined;
  try {
    // Not blocking: opening a pipe left there must not stop Codename: Kaiju.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    const raw: unknown = st.isFile() && st.size <= most ? JSON.parse(fs.readFileSync(fd, 'utf8')) : null;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  } catch {
    return {};
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The Version in the helper's file when it is above `running`, read fresh each time; else null. */
export function readNewestVersion(file: string, running: string): NewestVersion | null {
  const { version, notes } = readJson(file);
  if (typeof version !== 'string' || typeof notes !== 'string' || !isNewer(version, running)) return null;
  return { version, notes };
}
