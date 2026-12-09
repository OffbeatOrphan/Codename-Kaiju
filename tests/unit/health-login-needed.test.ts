// A provider kept with no login, at a server that needs one: real providers answer
// 480 ("authentication required") to every read until AUTHINFO. A health check there could not check anything, so it
// must end as an error, never as missing articles: "blocked" makes a good Source look bad. Goes through the health-check
// pipeline the Play-time check calls, against a fake news server on loopback.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { performHealthCheck } from '../../src/health/index.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';

const commands: string[] = [];
const server = net.createServer(socket => {
  socket.on('error', () => {});
  socket.write('200 synthetic news ready\r\n');
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk.toString('latin1');
    for (let i = buffer.indexOf('\r\n'); i >= 0; i = buffer.indexOf('\r\n')) {
      const command = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      commands.push(command);
      socket.write(command.startsWith('QUIT') ? '205 bye\r\n' : '480 Authentication required\r\n');
    }
  });
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
after(() => new Promise<void>(r => server.close(() => r())));

const url = 'http://127.0.0.1/health-login-needed.nzb';
const segments = [1, 2, 3, 4, 5].map(n => `<segment bytes="200" number="${n}">login-needed-${n}@fake</segment>`).join('');
cacheNzbContent(url, `<?xml version="1.0"?><nzb><file subject="Login.Needed.Video.mkv"><segments>${segments}</segments></file></nzb>`);

test('a server that wants a login for every read: the check could not check, it is not missing articles', async () => {
  const provider = { id: 'no-login', name: 'No login', type: 'pool' as const, enabled: true, host: '127.0.0.1',
    port: (server.address() as net.AddressInfo).port, useTLS: false, username: '', password: '' };
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: false, sampleCount: 3 });
  assert.equal(result.status, 'error', result.message);
  assert.equal(result.playable, false);
  assert.ok(commands.length > 0, 'the server was asked');
});
