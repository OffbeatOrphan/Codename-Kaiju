/**
 * The helper's file: `helper.json` in Codename: Kaiju's settings folder, written on an installed computer
 * by the Installer's helper, which runs outside Docker and so sees the computer's network (installer/codename_kaiju.py).
 * Development and the tests' copies have none, and then nothing here changes anything.
 *
 *   { "address": "192.168.1.20", "port": 1337,   the computer's address and Codename: Kaiju's port
 *     "desktopSleepsWhenPluggedIn": false,        the install's check of the desktop's sleep setting
 *     "before": "0.1.1" }                         the Version that can be gone back to
 *
 * The file is data from outside Codename: Kaiju, so each fact is used only when it has its expected form.
 */

import { privateV4 } from './installAddress.js';
import { isVersion, readJson } from './newestVersion.js';

/** What the helper's file says, each fact only when it has its form; {} without the file. */
export interface HelperFacts {
  /** The base URL the TV reaches Codename: Kaiju at, from the helper's address and port, such as "http://192.168.1.20:1337". */
  addressUrl?: string;
  desktopSleepsWhenPluggedIn?: boolean;
  before?: string;
}

const MAX_BYTES = 64 * 1024;
const octet = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const ipv4 = new RegExp(`^${octet}\\.${octet}\\.${octet}\\.${octet}$`);

/** Read the helper's file at `file`, fresh each time (the helper rewrites it when the computer's address changes). */
export function readHelperFile(file: string): HelperFacts {
  const f = readJson(file, MAX_BYTES);
  const facts: HelperFacts = {};
  if (typeof f.address === 'string' && ipv4.test(f.address) && privateV4(f.address)
    && Number.isInteger(f.port) && (f.port as number) >= 1 && (f.port as number) <= 65535) {
    facts.addressUrl = `http://${f.address}:${f.port}`;
  }
  if (typeof f.desktopSleepsWhenPluggedIn === 'boolean') facts.desktopSleepsWhenPluggedIn = f.desktopSleepsWhenPluggedIn;
  if (isVersion(f.before)) facts.before = f.before;
  return facts;
}
