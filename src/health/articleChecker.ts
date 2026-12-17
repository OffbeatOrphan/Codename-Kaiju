/**
 * Article Checker
 *
 * Verifies article existence on Usenet providers using NNTP STAT commands.
 * Supports pipelined checks, per-provider verification, and multi-provider
 * fallback (pool providers checked in parallel, then backup providers for missing).
 */

import * as net from 'net';
import * as tls from 'tls';
import type { UsenetProvider } from '../types.js';
import { connectToUsenet, closeGracefully, NntpConnectionPool, NEEDS_LOGIN } from './nntpConnection.js';

/**
 * Check which articles exist on a Usenet connection.
 * Only a 430 says an article is missing: a provider that could not answer says nothing of the Source. Any other
 * answer but 223, and a connection that fails, closes or stays silent before the last answer, rejects.
 */
export async function checkArticlesDetailed(
  socket: net.Socket | tls.TLSSocket,
  messageIds: string[],
  timeoutMs: number = 30000
): Promise<{ existing: string[]; missing: string[] }> {
  if (messageIds.length === 0) return { existing: [], missing: [] };
  return new Promise((resolve, reject) => {
    const existing: string[] = [];
    const missing: string[] = [];
    let checked = 0;
    let buffer = '';

    const finish = (error?: Error) => {
      clearTimeout(timeout);
      socket.removeListener('data', dataHandler);
      socket.removeListener('error', finish);
      socket.removeListener('close', closeHandler);
      socket.removeListener('end', closeHandler);
      if (error) reject(error); else resolve({ existing, missing });
    };
    const timeout = setTimeout(() => finish(new Error(`Article check timeout after ${timeoutMs}ms`)), timeoutMs);

    const dataHandler = (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split('\r\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        const code = line.slice(0, 3);
        if (code === '223') existing.push(messageIds[checked++]);
        else if (code === '430') missing.push(messageIds[checked++]);
        // 480: the server wants a login for every read (a provider kept with no login).
        else return finish(new Error(code === '480' ? NEEDS_LOGIN : `the provider answered ${code} to a check`));
        // All pipelined responses received
        if (checked >= messageIds.length) return finish();
      }
    };
    const closeHandler = () => finish(new Error('the provider closed the connection before its last answer'));

    socket.on('data', dataHandler);
    socket.on('error', finish);
    socket.on('close', closeHandler);
    socket.on('end', closeHandler);

    // Pipeline all STAT commands in a single write instead of one-at-a-time.
    // NNTP responses arrive in order, so we match them by index.
    const pipeline = messageIds.map(id => `STAT <${id}>`).join('\r\n') + '\r\n';
    socket.write(pipeline);
  });
}

/**
 * Check articles on a single provider
 * Uses pool if available, otherwise connects and disconnects
 */
export async function checkArticlesOnProvider(
  provider: UsenetProvider,
  messageIds: string[],
  pool?: NntpConnectionPool
): Promise<{ existing: string[]; missing: string[] }> {
  if (pool) {
    const socket = await pool.acquire(provider);
    try {
      const result = await checkArticlesDetailed(socket, messageIds);
      pool.release(provider, socket);
      return result;
    } catch (err) {
      try { socket.destroy(); } catch {}
      throw err;
    }
  }
  const socket = await connectToUsenet(provider);
  try {
    const result = await checkArticlesDetailed(socket, messageIds);
    closeGracefully(socket);
    return result;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

/**
 * Check articles across multiple providers with fallback
 * Pool providers are checked first, then backup providers for the articles none of them has.
 * An article counts as missing only when every provider switched on said so: with one that could not answer, this rejects.
 */
export async function checkArticlesMultiProvider(
  providers: UsenetProvider[],
  messageIds: string[],
  pool?: NntpConnectionPool
): Promise<{ totalExists: number; totalMissing: number; missingIds: string[]; providersUsed: Array<{ id: string; name: string; type: 'pool' | 'backup'; found: number; total: number }> }> {
  const enabled = providers.filter(p => p.enabled);
  if (enabled.length === 0) throw new Error('No enabled providers configured');

  const foundIds = new Set<string>();
  const providersUsed: Array<{ id: string; name: string; type: 'pool' | 'backup'; found: number; total: number }> = [];
  let failures = 0;

  for (const type of ['pool', 'backup'] as const) {
    const ids = messageIds.filter(id => !foundIds.has(id));
    if (ids.length === 0) break;
    // All of a kind in PARALLEL, with the same full set of IDs
    const answers = await Promise.all(enabled.filter(p => p.type === type).map(async provider => {
      try {
        return { provider, existing: (await checkArticlesOnProvider(provider, ids, pool)).existing };
      } catch (err) {
        failures++;
        console.warn(`  [provider] ${type === 'pool' ? 'Pool' : 'Backup'} check failed: ${err}`);
        return { provider, existing: [] };
      }
    }));
    for (const { provider, existing } of answers) {
      if (existing.length > 0) providersUsed.push({ id: provider.id, name: provider.name, type, found: existing.length, total: ids.length });
      for (const id of existing) foundIds.add(id);
    }
  }

  const missingIds = messageIds.filter(id => !foundIds.has(id));
  if (missingIds.length > 0 && failures > 0) {
    throw new Error(failures === enabled.length ? 'All providers failed to connect' : 'Not every provider could answer');
  }
  return { totalExists: foundIds.size, totalMissing: missingIds.length, missingIds, providersUsed };
}
