// The real server (src/server.ts) with no BACKEND_ID, so with the Yamata Reactor, the default Backend
// (tests/unit/reactor-server.ts starts it, with a small program in the Reactor's place).
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kaiju-server.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provider, startReactorServer } from './reactor-server.ts';

test('server.ts runs the Yamata Reactor: start, start-up check, saves, both Clear buttons and the stop', { timeout: 90_000 }, async t => {
  const { api, asked, log, says, signUp, startupCheck, stop } = await startReactorServer(t.signal);
  let last: { what: string }[] = [];
  try {
    await says(/is running!/);
    await says(/Start-up check: Yamata Reactor reached, the Usenet provider logged in/);
    const check = startupCheck();
    assert.deepEqual([check.reactor, check.provider], ['reached', 'logged in']);
    assert.equal(asked('/v1/login-test').length, 1, 'the Reactor makes the login');
    assert.deepEqual(asked('/v1/config').map(c => c.providers[0].password), ['synthetic-word']);

    await signUp();
    await api('POST', '/api/usenet/provider', { ...provider, password: 'changed-word' });
    assert.equal(asked('/v1/config').at(-1).providers[0].password, 'changed-word', 'a saved provider reaches it');
    const tuning = await api('PUT', '/api/distributor-settings', { gate_threshold: 600 });
    assert.equal(tuning.settings.gate_threshold, 600);
    assert.equal(asked('/v1/config').at(-1).settings.gate_threshold, 600, 'a saved number reaches it');
    const engine = await api('GET', '/api/usenet/reactor');
    assert.deepEqual([engine.ok, engine.backend, Object.values(engine.reactor ?? {}).includes(7)], [true, 'kaiju', true]);

    await api('POST', '/api/status/clear-history');
    assert.deepEqual(asked('/v1/cache/clear'), [], 'Clear history asks the Reactor nothing');
    assert.equal((await api('POST', '/api/status/clear-cache')).cleared.video.bytes, 2097152);
    assert.deepEqual(asked('/v1/cache/clear'), [{ scope: 'all' }]);
    assert.doesNotMatch(log(), /AltMount/, 'AltMount is never set up');
  } finally {
    last = await stop();
  }
  assert.equal(last.at(-1)?.what, 'stdin closed', 'it ends with the server');
  assert.equal(last.filter(n => n.what === 'started').length, 1, 'one program, once');
});

/** What the Reactor says of a login; the words Save and test gives for it; and whether the start-up check tries that login again:
 *  never one the provider rejected, which could lock the account, but for once and much later when its words are unclear. */
const LOGINS: [name: string, answer: { code?: number; message: string }, words: string, again: 'no' | 'later' | 'soon'][] = [
  ['wrong password', { code: 481, message: 'wrong password' }, 'Login failed: the server rejected the username or password. Check both.', 'no'],
  ['no login given', { code: 480, message: 'login first' }, 'This server needs a login: enter the username and password from your provider\'s welcome email.', 'no'],
  ['refused in unclear words', { code: 482, message: 'no' }, 'Login failed: the server rejected the username or password. Check both.', 'later'],
  ['out of connections', { code: 481, message: 'too many connections' }, 'Login failed: the server refused this account (too many connections). It may be out of connections or not active.', 'soon'],
  ['account not active', { code: 502, message: 'not active' }, 'Login failed: the server refused this account (not active). It may be out of connections or not active.', 'soon'],
  ['not reached', { code: 0, message: 'no answer' }, 'Couldn\'t log in to the server (no answer). Check the server address, port and TLS.', 'soon'],
  ['not tried', { message: 'the Distributor is busy' }, 'Codename: Kaiju couldn\'t test the login: the Yamata Reactor is busy.', 'soon'],
];

test('server.ts says what each failed login means, and tries again only one that was not rejected', { timeout: 90_000 }, async t => {
  const one = async ([name, answer, words, again]: typeof LOGINS[number]) => {
    const s = await startReactorServer(t.signal, { ok: false, ...answer });
    try {
      await s.says(/is running!/);
      const done = /Start-up check: Yamata Reactor reached, the Usenet provider failed/;
      // A second try comes 1 s after the first.
      await s.askedTimes('/v1/login-test', again === 'soon' ? 2 : 1);
      if (again !== 'soon') {
        await new Promise(r => setTimeout(r, 1500)); // sleep-ok: shows that no second try comes
        assert.equal(s.asked('/v1/login-test').length, 1, `${name}: not tried again`);
      }
      assert.equal(done.test(s.log()), again === 'no', `${name}: the check is over`);
      assert.deepEqual([s.startupCheck().provider, s.startupCheck().providerDetail], ['failed', words], name);

      await s.signUp();
      const saved = await s.call('POST', '/api/usenet/provider', { ...provider, password: 'typed-word' });
      assert.deepEqual([saved.status, saved.said], [422, { ok: false, message: words }], name);
      assert.equal(s.asked('/v1/login-test').at(-1).password, 'typed-word');
      assert.equal(s.asked('/v1/config').some(c => c.providers[0].password === 'typed-word'), false, `${name}: not saved`);
    } finally {
      await s.stop();
    }
  };
  await Promise.all(LOGINS.map(one));
});
