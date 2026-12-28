/**
 * Codename: Kaiju repairs the Kaiju Version Helper, with no button. The helper renews
 * `helper-alive` in Codename: Kaiju's settings folder every minute; only the file's time counts. Codename: Kaiju looks once a
 * minute, and after DEAD_LOOKS looks with the same time (so only while Codename: Kaiju ran and the computer was awake) it
 * fetches the newest Version's helper and leaves it in `new-helper/`. The rescue program on the computer checks the
 * owner's signature and swaps it in (installer/rescue.py); nothing here is trusted by it. At most one helper is left a
 * day; a fetch that failed is tried again after an hour. When the helper still does not answer, the settings pages
 * show one line to paste in a terminal. Without `helper-alive` (development, the tests' copies, an older Version) nothing happens.
 *
 * Which Version: the published Release with the highest number, never older than the one that runs. A Version takes
 * Versions no longer marked a pre-release; a Test Version takes any. A Release without a signature is passed over.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ALIVE_FILE, NEW_HELPER, isNewer, isVersion, readJson } from './newestVersion.js';
import { replaceFile } from '../utils/replaceFile.js';

const NEWEST_FILE = 'newest-version.json';
/** When a helper was last fetched, or tried to be: { at, left, tag? }. */
const STATE_FILE = 'helper-repair.json';
const LOOK_MS = 60_000;
const DEAD_LOOKS = 10;
const HOUR_MS = 3_600_000;

const RELEASES_LIST = 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases';
/** Where the repair line downloads the Version's program from. Only the code says it (DEVELOPING.md, "Before the repo moves or goes private"). */
const REPAIR_FROM = 'https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download';
/** The helper's three files, with the most bytes each may have (as installer/rescue.py's LIMITS). */
const FILES = { 'codename_kaiju.py': 5 << 20, 'codename-kaiju-version.json': 64 << 10, 'codename-kaiju-version.json.sig': 4 << 10 };
const LIST_BYTES = 10 << 20;

const words = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function download(url: string, most: number): Promise<Buffer> {
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok || !r.body) throw new Error(`${url} answered ${r.status}`);
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of r.body) {
    size += part.length;
    if (size > most) throw new Error(`${url} is too big`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export class HelperRepair {
  private lastAlive: number | null = null;
  private quietLooks = 0;
  private looksSinceTry = Infinity;
  private looking = false;
  private broken = false;
  private fetching?: Promise<string>;
  /** STATE_FILE's content, kept here too: a settings folder that cannot be written never makes the fetches more. */
  private tried: Record<string, unknown>;

  constructor(private readonly configDir: string, private readonly version: string) {
    this.tried = readJson(this.file(STATE_FILE));
  }

  start(): void {
    const look = () => { void this.look().catch(err => console.warn(`⚠️  The helper's repair: ${words(err)}`)); };
    look();
    setInterval(look, LOOK_MS).unref();
  }

  /** The line to paste in a terminal, once a fetched helper did not help; null while nothing is wrong. */
  line(): string | null {
    return this.broken ? this.repairLine() : null;
  }

  /**
   * The newest Version's program with `repair <tag>`: the last one fetched or the one being updated to (`to`),
   * whichever is higher, but never older than the one that runs. The line runs with sudo, so its address is the one
   * written here (REPAIR_FROM) and nothing from the settings folder goes into it but a Version's number. The program
   * checks the Version's signature with the rescue program on the laptop before it downloads or puts in anything else
   * (installer/codename_kaiju.py, repair).
   */
  repairLine(to?: string): string {
    const { tag } = this.tried;
    const fetched = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : undefined;
    const known = 'v' + [fetched, to].reduce<string>((best, v) => (v !== undefined && isNewer(v, best) ? v : best), this.version);
    const url = `${REPAIR_FROM}/${known}/codename_kaiju.py`;
    return `python3 -I -c "import urllib.request; urllib.request.urlretrieve('${url}', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair ${known}`;
  }

  /** Fetches the newest Version's helper and leaves it for the rescue program; returns its tag. One fetch at a time. */
  fetchFreshHelper(): Promise<string> {
    this.fetching ??= this.fetchAndLeave().finally(() => { this.fetching = undefined; });
    return this.fetching;
  }

  private async fetchAndLeave(): Promise<string> {
    const { tag, urls } = await this.newest();
    const part = this.file(`.${NEW_HELPER}.part`);
    fs.rmSync(part, { recursive: true, force: true });
    try {
      fs.mkdirSync(part);
      for (const [name, most] of Object.entries(FILES)) fs.writeFileSync(path.join(part, name), await download(urls[name], most), { mode: 0o600 });
      fs.rmSync(this.file(NEW_HELPER), { recursive: true, force: true });
      fs.renameSync(part, this.file(NEW_HELPER));
    } finally {
      fs.rmSync(part, { recursive: true, force: true });
    }
    return tag;
  }

  private file(name: string): string {
    return path.join(this.configDir, name);
  }

  /** Where the Releases list is, as the helper last wrote it. What is fetched from there is left for the rescue program, which checks its signature. */
  private place(): string {
    const { place } = readJson(this.file(NEWEST_FILE));
    return typeof place === 'string' && /^https?:\/\//.test(place) ? place : RELEASES_LIST;
  }

  private async look(): Promise<void> {
    if (this.looking) return; // a fetch is still under way
    let alive: number;
    try {
      alive = fs.lstatSync(this.file(ALIVE_FILE)).mtimeMs;
    } catch {
      this.broken = false;
      return;
    }
    this.looksSinceTry++;
    if (alive !== this.lastAlive) {
      this.lastAlive = alive;
      this.quietLooks = 0;
      this.broken = false;
      return;
    }
    if (++this.quietLooks < DEAD_LOOKS) return;
    const age = Date.now() - Number(this.tried.at);
    if (age >= 0 && age < (this.tried.left === true ? 24 : 1) * HOUR_MS) {
      if (this.looksSinceTry >= DEAD_LOOKS) this.broken = true;
      return;
    }
    this.looking = true;
    this.looksSinceTry = 0;
    this.tried = { ...this.tried, at: Date.now(), left: false };
    try {
      const tag = await this.fetchFreshHelper();
      this.tried = { ...this.tried, left: true, tag };
      console.log(`🛟 The Kaiju Version Helper does not answer: left ${tag}'s for the rescue program`);
    } catch (err) {
      console.warn(`⚠️  The Kaiju Version Helper does not answer, and a fresh one could not be fetched: ${words(err)}`);
    } finally {
      this.looking = false;
    }
    replaceFile(this.file(STATE_FILE), JSON.stringify(this.tried) + '\n', 0o600);
  }

  private async newest(): Promise<{ tag: string; urls: Record<string, string> }> {
    const list: unknown = JSON.parse((await download(this.place(), LIST_BYTES)).toString('utf8'));
    if (!Array.isArray(list) || !isVersion(this.version)) throw new Error('the list of releases could not be read');
    const test = this.version.includes('-test.');
    let best: { tag: string; number: string; urls: Record<string, string> } | null = null;
    for (const r of list) {
      const tag: unknown = r?.tag_name;
      const number = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : null;
      if (!isVersion(number) || r.draft || (!test && (r.prerelease || number.includes('-test.'))) || isNewer(this.version, number)) continue;
      const assets: { name?: unknown; browser_download_url?: unknown }[] = Array.isArray(r.assets) ? r.assets : [];
      const urls = Object.fromEntries(assets.filter(a => a && Object.hasOwn(FILES, String(a.name))).map(a => [a.name, String(a.browser_download_url)]));
      if (Object.keys(urls).length < Object.keys(FILES).length) continue;
      if (!best || isNewer(number, best.number)) best = { tag: `v${number}`, number, urls };
    }
    if (!best) throw new Error('no signed version in the list of releases is as new as this one');
    return best;
  }
}
