/**
 * The address the Install page builds the manifest link from: the link a player on another device
 * adds, so it must be one that device reaches.
 *
 * 1. The configured base URL (BASE_URL), when one is set; else the address saved on the Install page (below); else, on
 *    an installed computer, the computer's address and Codename: Kaiju's port as the Installer's helper wrote them
 *    (src/setup/helperFile.ts): the helper runs outside Docker, so it sees the network Codename: Kaiju's container cannot.
 * 2. Else the address the viewer opened these settings at, when that is a network address: the browser reached it, and
 *    the port is the one published to the network (the compose file may map Codename: Kaiju's 1337 to another).
 * 3. Else, opened at localhost on the machine itself, the machine's LAN address with that port.
 * Never localhost, and never a container-internal address: inside a container Codename: Kaiju's own addresses are the
 * container network's, so when the browser gives no network address the answer is that it cannot tell, in words,
 * and the Install page asks for the address: `typedAddress` checks it, the route tests that
 * Codename: Kaiju answers there and saves it as config's `baseUrl`.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { webAddressOf } from '../webAddress.js';

export interface AddressFacts {
  baseUrl?: string;
  /** The address saved on the Install page (config's `baseUrl`). */
  savedUrl?: string;
  /** The helper's address with its port (the helper's file), such as "http://192.168.1.20:1337". */
  helperUrl?: string;
  /** The Host the viewer's browser asked for, such as "192.168.1.20:1337". */
  requestHost?: string;
  protocol: string;
  /** The port Codename: Kaiju listens on, for a Host without one. */
  port: number;
  interfaces: ReturnType<typeof os.networkInterfaces>;
  inContainer: boolean;
}

export type InstallAddress =
  | { base: string; from: 'base-url' | 'saved' | 'helper' | 'browser' | 'lan' }
  | { base: null; why: string };

/** This machine's own addresses: 127.0.0.0/8, ::1 and the two that mean "any of mine". An IPv6 address is compared by
 *  its value, so its long form and an IPv4 address written as IPv6 (::ffff:127.0.0.1) match too. */
const LOOPBACK_ADDRESSES = new net.BlockList();
LOOPBACK_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_ADDRESSES.addAddress('0.0.0.0', 'ipv4');
LOOPBACK_ADDRESSES.addAddress('::1', 'ipv6');
LOOPBACK_ADDRESSES.addAddress('::', 'ipv6');

/** Whether `host` (an IPv6 address without its brackets) is this machine itself: localhost, or a whole IP address that
 *  is one of its own. A name is never read as an address. */
export function isLoopback(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const version = net.isIP(host);
  return version !== 0 && LOOPBACK_ADDRESSES.check(host, version === 6 ? 'ipv6' : 'ipv4');
}

/** Split "host:port", "[v6]:port" or a bare host. */
function splitHost(hostHeader: string): { host: string; port?: string } {
  const h = hostHeader.split(',')[0].trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(h);
  if (v6) return { host: v6[1], port: v6[2] };
  const m = /^([^:]+)(?::(\d+))?$/.exec(h);
  return m ? { host: m[1].toLowerCase(), port: m[2] } : { host: h };
}

/** A split-off `host` as a URL has it, which writes a short address (127.1) in full; as it is when no URL can have it. */
function asInUrl(host: string): string {
  try {
    return new URL(`http://${host.includes(':') ? `[${host}]` : host}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return host;
  }
}

/** A private IPv4 address (10/8, 172.16/12, 192.168/16): one on a home network. */
export const privateV4 = (a: string) => /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
/** Docker's and Podman's bridges: an address on one is the host's side of a container network, not the LAN. */
const bridgeName = (name: string) => /^(docker|br-|veth|cni|podman|virbr|lxc|lxd)/.test(name);

function ownAddresses(interfaces: AddressFacts['interfaces']): string[] {
  return Object.values(interfaces).flatMap(list => (list ?? []).map(i => i.address.toLowerCase()));
}

/** The machine's LAN address: a non-internal IPv4 on a real interface, a private one first. */
function lanAddress(interfaces: AddressFacts['interfaces']): string | undefined {
  const found = Object.entries(interfaces)
    .filter(([name]) => !bridgeName(name))
    .flatMap(([, list]) => (list ?? []).filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address));
  return found.find(privateV4) ?? found[0];
}

export function installAddress(f: AddressFacts): InstallAddress {
  if (f.baseUrl) return { base: f.baseUrl.replace(/\/+$/, ''), from: 'base-url' };
  if (f.savedUrl) return { base: f.savedUrl.replace(/\/+$/, ''), from: 'saved' };
  if (f.helperUrl) return { base: f.helperUrl, from: 'helper' };
  const asked = f.requestHost ? splitHost(f.requestHost) : undefined;
  if (asked && !isLoopback(asInUrl(asked.host)) && !(f.inContainer && ownAddresses(f.interfaces).includes(asked.host))) {
    const host = asked.host.includes(':') ? `[${asked.host}]` : asked.host;
    return { base: `${f.protocol}://${host}${asked.port ? `:${asked.port}` : ''}`, from: 'browser' };
  }
  const port = asked?.port ?? String(f.port);
  if (!f.inContainer) {
    const ip = lanAddress(f.interfaces);
    if (ip) return { base: `http://${ip}:${port}`, from: 'lan' };
    return { base: null, why: 'Codename: Kaiju can\'t see a network address other devices reach this computer at. Type the address below, or open these settings from it.' };
  }
  return {
    base: null,
    why: "Codename: Kaiju runs in a container, so it can't see this computer's address on your network. Type the address below (for example http://192.168.1.20:1337), or open these settings from it.",
  };
}

/**
 * The address a player reached Codename: Kaiju's add-on at, from an add-on request's Host header: such as
 * "http://192.168.1.20:1337". None for a player on the machine itself (localhost): that is not the TV, and its address
 * is no link another device can use. None for a Host that is no address.
 */
export function playerAddressOf(hostHeader: string | undefined, protocol: string): string | undefined {
  if (!hostHeader || hostHeader.length > 300) return undefined;
  const { host, port } = splitHost(hostHeader);
  if (!host || isLoopback(asInUrl(host))) return undefined;
  try {
    const u = new URL(`${protocol}://${host.includes(':') ? `[${host}]` : host}${port ? `:${port}` : ''}`);
    return u.hostname && u.pathname === '/' && !u.username ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The address warning: on an installed computer (the helper's file names its address), when the address the
 * Install page's link is built from is not the one a player last reached the add-on at, the TV's link points to
 * nothing. Returns the address the TV still uses then. None before any player has used Codename: Kaiju, and none without
 * the helper. A link built from an address saved by hand is compared the same way: it is the link the TV must add.
 */
export function staleTvAddress(f: { linkBase: string; helperUrl?: string; tvAddress?: string }): string | undefined {
  if (!f.helperUrl || !f.tvAddress) return undefined;
  let link: string;
  try {
    link = new URL(f.linkBase).origin;
  } catch {
    return undefined;
  }
  return link === f.tvAddress ? undefined : f.tvAddress;
}

/**
 * The address typed on the Install page, as a base URL: http or https, a host that isn't this machine's loopback, an
 * optional port and path, no query. Its problem in words otherwise.
 */
export function typedAddress(typed: unknown): { base: string } | { error: string } {
  const raw = typeof typed === 'string' ? typed.trim() : '';
  if (!raw) return { error: 'Type the address other devices open Codename: Kaiju at, such as http://192.168.1.20:1337.' };
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return { error: 'That isn\'t an address. Type it as http://192.168.1.20:1337.' };
  }
  if (!webAddressOf(u.href)) return { error: 'The address starts with http:// or https://.' };
  if (u.search || u.hash || u.username) return { error: 'Type only the address and port, such as http://192.168.1.20:1337.' };
  if (isLoopback(u.hostname.replace(/^\[|\]$/g, ''))) {
    return { error: 'That address only works on this computer. Type the one other devices use, such as http://192.168.1.20:1337.' };
  }
  return { base: `${u.origin}${u.pathname}`.replace(/\/+$/, '') };
}

/** Whether Codename: Kaiju runs in a container (Docker or Podman), where its own addresses are the container network's. */
export function runsInContainer(): boolean {
  return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
}
