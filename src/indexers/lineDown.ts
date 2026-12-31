/**
 * Whether the line is down, or one indexer alone. An NZB grab that got no answer says neither: during a short
 * drop every indexer fails the same way, and a Walk that crossed each one off would end seconds before the line is back.
 *
 * So the switched-on indexers are looked at: a bare connection to each, at its own saved address and by the rules of
 * every other call to it, with nothing asked, which counts against no allowance. The address an NZB's link names is never
 * looked at: the indexer's answers chose it, not the owner. One indexer can be reached: the line is up, and the one that
 * failed is itself at fault. None can: the line is down, and the grab waits for it, for a while. The indexers at home and
 * those on the internet are looked at apart, as a line that drops takes only the second kind away.
 *
 * Nothing is remembered of an outage: each grab that meets one waits for itself. One that waited in vain names every
 * indexer of the line (LineDownError), so its Walk asks none of them again and ends after that one wait.
 */

import net from 'node:net';
import { getIndexers } from '../config/index.js';
import { publicLookup, requirePublicHost } from '../localAddress.js';
import { requireWebAddress } from '../webAddress.js';
import { namedIndexerIsLocal, indexerIsLocal } from './indexerPlace.js';

/** In an object, so that a test can shorten them. */
export const lineTimes = {
  /** The longest a grab waits for a dropped line: a drop takes 15 to 30 s. */
  longestMs: 45_000,
  nextLookMs: 2_000,
  connectMs: 3_000,
};

/** The line stayed down: none of these indexers, the switched-on ones on it, could be reached. */
export class LineDownError extends Error {
  constructor(message: string, readonly indexers: string[]) { super(message); this.name = 'LineDownError'; }
}

/** Whether a connection to the indexer can be made now. One on the internet is never followed to a local address. */
function canConnect(address: string, local: boolean, stop?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    let socket: net.Socket | undefined;
    const say = (yes: boolean) => { clearTimeout(limit); stop?.removeEventListener('abort', no); socket?.destroy(); resolve(yes); };
    const no = () => say(false);
    const limit = setTimeout(no, lineTimes.connectMs);
    stop?.addEventListener('abort', no, { once: true });
    try {
      const url = requireWebAddress(address);
      if (!local) requirePublicHost(url);
      const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
      socket = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port, ...(local ? {} : { lookup: publicLookup }) });
      socket.once('connect', () => say(true)).on('error', no);
    } catch {
      no();
    }
  });
}

/**
 * An indexer gave a grab no answer. 'there': it can be reached now. 'back': so it can, after the line was down. 'not':
 * it alone can't be, it is not switched on, or the `stop` came. Throws a LineDownError, `message` its words, when the line
 * was down for the longest time.
 */
export async function reachIndexer(name: string | undefined, message: string, stop?: AbortSignal): Promise<'there' | 'back' | 'not'> {
  const local = await namedIndexerIsLocal(name);
  const switchedOn = getIndexers().filter(i => i.enabled);
  const places = await Promise.all(switchedOn.map(indexerIsLocal));
  const line = switchedOn.filter((_, i) => places[i] === local);
  if (!line.some(i => i.name === name)) return 'not';
  const until = Date.now() + lineTimes.longestMs;
  for (let waited = false; !stop?.aborted; waited = true) {
    const reached = await Promise.all(line.map(i => canConnect(i.url, local, stop)));
    if (stop?.aborted) break;
    if (reached.includes(true)) {
      if (waited) console.log('🌐 The line is back: the indexers can be reached again');
      return !line.some((i, at) => i.name === name && reached[at]) ? 'not' : waited ? 'back' : 'there';
    }
    if (!waited) console.warn('🌐 No switched-on indexer can be reached: the line seems down, its return is waited for');
    if (Date.now() + lineTimes.nextLookMs > until) throw new LineDownError(message, line.map(i => i.name));
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); stop?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, lineTimes.nextLookMs);
      stop?.addEventListener('abort', done, { once: true });
    });
  }
  return 'not';
}
