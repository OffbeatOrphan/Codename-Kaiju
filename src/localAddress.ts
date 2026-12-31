/**
 * Which addresses are local: on this computer or the home network, and every other address that is not one on the
 * internet. An indexer the owner added at an internet address is never followed to one: its requests connect through
 * `publicOnly`, whose name lookup refuses a name with a local address among those it resolves to, so what is checked is
 * the address connected to; a host written as an IP address never reaches a lookup and is checked by itself
 * (`requirePublicHost`). src/indexerFetch.ts uses both; src/indexers/indexerPlace.ts says which indexers are local.
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** The name lookup every check here uses. A test puts its own in. */
export const indexerDns: { lookup: typeof dns.lookup } = { lookup: dns.lookup };

/** Thrown in place of a connection to a local address. */
export class LocalAddressError extends Error {
  readonly code = 'ERR_LOCAL_ADDRESS';
  constructor(host: string) {
    super(`${host} is on this computer or the home network, where an indexer added at an internet address may not send the app `
      + '(if the indexer itself is there now, save its address again on the Indexers page)');
    this.name = 'LocalAddressError';
  }
}

/** This computer (0/8, 127/8), private networks (10/8, 172.16/12, 192.168/16), the shared range providers and Tailscale
 *  use (100.64/10), link-local with the cloud metadata address (169.254/16), and multicast and reserved (224/3). */
function localV4(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

/** An IPv6 address as its 16 bytes, or null when it is not one. */
function bytesOfV6(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let text = ip.split('%')[0]; // without a zone
  const quad = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text); // an IPv4 address written at its end
  if (quad) {
    const [a, b, c, d] = quad.slice(2).map(Number);
    text = `${quad[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const groups = (part: string | undefined) => (part ? part.split(':') : []);
  const front = groups(head), back = groups(tail);
  const all = tail === undefined ? front : [...front, ...Array<string>(8 - front.length - back.length).fill('0'), ...back];
  if (all.length !== 8) return null;
  return all.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; });
}

/** Whether an IP address, as text, is local. Anything that is no IP address counts as local too. */
export function isLocalIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return localV4(a, b);
  }
  const b = bytesOfV6(ip);
  if (!b) return true;
  const zeros = (from: number, to: number) => b.slice(from, to).every(x => x === 0);
  // An IPv4 address inside an IPv6 one counts as that IPv4 address: mapped (::ffff:0:0/96), the old compatible form
  // (::/96, which holds :: and ::1), NAT64 (64:ff9b::/96) and 6to4 (2002::/16). NAT64's range for use inside one
  // network (64:ff9b:1::/48) is local whatever it holds.
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return localV4(b[12], b[13]);
  if (zeros(0, 12)) return localV4(b[12], b[13]);
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return localV4(b[12], b[13]);
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0 && b[5] === 1) return true;
  if (b[0] === 0x20 && b[1] === 0x02) return localV4(b[2], b[3]);
  // Unique local (fc00::/7, cloud metadata's fd00:ec2::254 too), link-local and the old site-local (fe80::/9), multicast.
  return (b[0] & 0xfe) === 0xfc || (b[0] === 0xfe && b[1] >= 0x80) || b[0] === 0xff;
}

/** The host of a web address as a lookup or isIP takes it: an IPv6 address without its brackets. */
const hostOf = (address: URL): string => address.hostname.replace(/^\[|\]$/g, '');

/** Thrown when a local indexer's first connection resolves only to internet addresses. */
export class InternetAddressError extends Error {
  readonly code = 'ERR_INTERNET_ADDRESS';
  constructor(host: string) {
    super(`${host} answered with an internet address instead of a local one; try again`);
    this.name = 'InternetAddressError';
  }
}

/** Throws LocalAddressError when the address's host is written as a local IP address. A name is left to the lookup. */
export function requirePublicHost(address: URL): void {
  const host = hostOf(address);
  if (net.isIP(host) && isLocalIp(host)) throw new LocalAddressError(host);
}

/**
 * Whether a web address is local, as its owner typed it: a host written as an IP address by that address, a name by
 * the addresses it has now, local when any one of them is. A computer at home often has a private IPv4 address and an
 * IPv6 one the provider gave it under one name; `publicLookup` refuses such a name, so it could be asked no other way.
 * Rejects when the name has no address.
 */
export async function addressIsLocal(address: string): Promise<boolean> {
  const host = hostOf(new URL(address));
  if (net.isIP(host)) return isLocalIp(host);
  const found = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
    indexerDns.lookup(host, { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
  });
  return found.some(a => isLocalIp(a.address));
}

/** A name lookup as Node's connections take one: every address the name has is checked, and one local address among
 *  them refuses the name. Node asks for all at once and tries them in turn, so none may be left unchecked. */
export const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  indexerDns.lookup(hostname, options, (err, address, family) => {
    const found = Array.isArray(address) ? address : [{ address }];
    if (!err && (found.length === 0 || found.some(a => isLocalIp(String(a.address))))) {
      callback(new LocalAddressError(hostname), address as string, family);
      return;
    }
    callback(err, address as string, family);
  });
};

/** How Node's own agents keep connections open between requests, which every other request of the app goes by. */
const KEPT_OPEN = { keepAlive: true, scheduling: 'lifo', timeout: 5000 } as const;

/** A name lookup that keeps only local addresses, refusing a name whose current addresses are all on the internet. */
const localLookup: net.LookupFunction = (hostname, options, callback) => {
  indexerDns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '' as never, 4);
      return;
    }
    const found = Array.isArray(addresses) ? addresses : [];
    const local = found.filter(a => isLocalIp(String(a.address)));
    if (local.length === 0) {
      callback(new InternetAddressError(hostname), '' as never, 4);
      return;
    }
    if (options.all) (callback as (e: NodeJS.ErrnoException | null, a: dns.LookupAddress[]) => void)(null, local);
    else callback(null, local[0].address, local[0].family);
  });
};

/**
 * The connections of every request for an indexer on the internet, as axios options: their own two agents, whose
 * lookup is `publicLookup`. They share no kept-open connection with a request to a local indexer, so a connection is
 * only ever reused when its address was checked as it was made.
 */
export const publicOnly = {
  httpAgent: new http.Agent({ ...KEPT_OPEN, lookup: publicLookup }),
  httpsAgent: new https.Agent({ ...KEPT_OPEN, lookup: publicLookup }),
};

/**
 * First-hop connections for a test search checked as local: resolves only to local addresses and never reuses a
 * kept-open socket, so a name that switches to an internet address cannot be saved as local.
 */
export const localOnly = {
  httpAgent: new http.Agent({ keepAlive: false, lookup: localLookup }),
  httpsAgent: new https.Agent({ keepAlive: false, lookup: localLookup }),
};
