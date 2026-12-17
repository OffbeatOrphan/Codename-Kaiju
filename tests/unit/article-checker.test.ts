// What the health check takes for a missing article: only a provider's own 430, and only when no provider was unable to
// answer: a provider in trouble says nothing of the Source. Real sockets on loopback.
// Run: node --import tsx --test tests/unit/article-checker.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { checkArticlesMultiProvider } from '../../src/health/articleChecker.ts';
import { performHealthCheck } from '../../src/health/healthCheckPipeline.ts';
import type { UsenetProvider } from '../../src/types.ts';
import { captureLogs } from './capture-logs.ts';
import { nzbWithNews, archiveFixture } from './health-nzb.ts';

const servers: net.Server[] = [];
after(() => { servers.forEach(s => s.close()); });

/** A provider that answers each STAT with the next of `answers`; null closes the connection instead. */
async function provider(type: 'pool' | 'backup', ...answers: (string | null)[]): Promise<UsenetProvider> {
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.write('200 hello\r\n');
    let n = 0;
    socket.on('data', data => {
      for (const line of String(data).split('\r\n')) {
        if (!line.startsWith('STAT')) continue;
        const answer = answers[n++];
        if (answer === null) return socket.end();
        socket.write(`${answer}\r\n`);
      }
    });
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { id: type, name: type, host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, useTLS: false, username: '', password: '', enabled: true, type };
}
/** A provider nobody can reach. */
async function down(type: 'pool' | 'backup'): Promise<UsenetProvider> {
  const p = await provider(type);
  await new Promise(r => servers.pop()!.close(r));
  return p;
}
const check = async (providers: UsenetProvider[], ids: string[]) => {
  let result: Awaited<ReturnType<typeof checkArticlesMultiProvider>> | Error | undefined;
  await captureLogs(async () => { result = await checkArticlesMultiProvider(providers, ids).catch((err: Error) => err); });
  return result!;
};

const HAS = '223 0 <a>', NO = '430 no such article';

test('a 430 is a missing article, also when a backup provider says it too', async () => {
  const alone = await check([await provider('pool', HAS, NO)], ['a', 'b']);
  assert.ok(!(alone instanceof Error));
  assert.deepEqual([alone.totalExists, alone.missingIds], [1, ['b']]);
  const both = await check([await provider('pool', HAS, NO), await provider('backup', NO)], ['a', 'b']);
  assert.ok(!(both instanceof Error));
  assert.deepEqual(both.missingIds, ['b']);
});

for (const answer of ['436 temporary failure, try again later', '400 service unavailable', '403 internal fault', '480 login first', '481 no', '502 too many connections', 'nonsense', null]) {
  test(`${answer === null ? 'a connection that closes early' : `"${answer}"`} is an error, not a missing article`, async () => {
    assert.ok(await check([await provider('pool', HAS, answer)], ['a', 'b']) instanceof Error);
    assert.ok(await check([await provider('pool', HAS, NO), await provider('backup', answer)], ['a', 'b']) instanceof Error, 'the backup may have it');
    assert.ok(await check([await provider('pool', answer, answer), await provider('backup', NO, NO)], ['a', 'b']) instanceof Error, 'the main one may have it');
    const found = await check([await provider('pool', answer, answer), await provider('backup', HAS, HAS)], ['a', 'b']);
    assert.ok(!(found instanceof Error), 'another provider has them all');
    assert.equal(found.totalExists, 2);
  });
}

test('a provider that cannot be reached is an error too, unless another has every article', async () => {
  assert.ok(await check([await provider('pool', HAS, NO), await down('backup')], ['a', 'b']) instanceof Error);
  const found = await check([await provider('pool', HAS, HAS), await down('backup')], ['a', 'b']);
  assert.ok(!(found instanceof Error));
});

test('the health check: a provider in trouble makes it an error, which is never a dead mark; a 430 still blocks', async () => {
  const status = async (url: string, providers: UsenetProvider[]) => {
    let result: Awaited<ReturnType<typeof performHealthCheck>> | undefined;
    await captureLogs(async () => { result = await performHealthCheck(url, providers, 'test-agent'); });
    return result!.status;
  };
  const video = await nzbWithNews([{ name: 'Movie.mkv', segs: 3, data: Buffer.alloc(3000, 0x41) }]);
  assert.equal(await status(video.url, [await provider('pool', HAS, '436 later', HAS)]), 'error');
  assert.equal(await status(video.url, [await provider('pool', HAS, NO, HAS)]), 'blocked');

  const archive = await nzbWithNews([{ name: 'Movie.part1.rar', segs: 1, data: archiveFixture('film-length.part1.rar') }]);
  assert.match(await status(archive.url, [archive.provider]), /^verified/);
  archive.news.body('', '436 later');
  assert.equal(await status(archive.url, [archive.provider]), 'error', 'its header could not be read');
  archive.news.body('', NO);
  assert.equal(await status(archive.url, [archive.provider]), 'blocked');
  assert.equal(await status(archive.url, [archive.provider, await down('backup')]), 'error');
});
