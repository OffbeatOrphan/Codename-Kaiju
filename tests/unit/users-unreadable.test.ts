// What a start says of a users.json it can't read: in words of its own, as for config.json (config-unreadable.test.ts), and
// the file stays as it was. Each start is a process of its own over a throwaway copy of src/, whose config folder is its own.
// The real server over such a file: tests/integration/ui-users-unreadable.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-users-unreadable-'));
fs.cpSync(path.join(repo, 'src'), path.join(app, 'src'), { recursive: true });
for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(repo, f), path.join(app, f));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
fs.mkdirSync(path.join(app, 'config'));
after(() => fs.rmSync(app, { recursive: true, force: true }));
const USERS = path.join(app, 'config', 'users.json');

function start(text?: string | Buffer): { unreadable: boolean; log: string } {
  if (text !== undefined) fs.writeFileSync(USERS, text);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)));
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "const a = await import('./src/auth/auth.ts'); console.log('UNREADABLE ' + a.usersUnreadable());"], { cwd: app, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return { unreadable: r.stdout.includes('UNREADABLE true'), log: r.stdout + r.stderr };
}

for (const [what, text, why] of [
  ['not JSON', '{"jwtSecret": synthetic-secret}', 'it is not whole JSON'],
  ['followed by something else', '{"users":[]} synthetic-secret', 'it is not whole JSON'],
  ['empty', '', 'it is empty'],
  ['another file', '{"jwtSecret":"synthetic-secret"}', 'it is not a login file'],
  ['one with an empty user', '{"jwtSecret":"synthetic-secret","users":[null]}', 'it is not a login file'],
  ['one with an empty install link', '{"users":[{"username":"synthetic","manifests":[null]}]}', 'its install links are not a list'],
]) {
  test(`a login file that is ${what} is left as it is, and the log says why in words of its own`, () => {
    const s = start(text);
    assert.equal(s.unreadable, true);
    assert.ok(s.log.includes(`What is wrong with it: ${why}.`), s.log);
    assert.ok(!s.log.includes('synth'), s.log);
    assert.equal(fs.readFileSync(USERS, 'utf8'), text);
  });
}

test('a username saved in another encoding is not silently changed: the file is refused', () => {
  const bytes = Buffer.from(JSON.stringify({ jwtSecret: 'x', deviceProfiles: true, users: [{ username: 'é', manifests: [] }] }), 'latin1');
  assert.equal(start(bytes).unreadable, true);
  assert.ok(fs.readFileSync(USERS).equals(bytes), 'the file is as it was');
});

test('a login file that can\'t be opened, a folder in its place, and a folder that can\'t be entered are no new copy', t => {
  const good = JSON.stringify({ jwtSecret: 'x', deviceProfiles: true, users: [] }), folder = path.dirname(USERS);
  fs.rmSync(USERS);
  fs.mkdirSync(USERS);
  assert.equal(start().unreadable, true, 'a folder');
  fs.rmdirSync(USERS);
  if (process.getuid?.() === 0) return t.skip('root opens every file');
  for (const [what, mode] of [[USERS, 0o600], [folder, 0o700]] as const) {
    fs.writeFileSync(USERS, good);
    fs.chmodSync(what, 0);
    try {
      assert.equal(start().unreadable, true, what);
    } finally {
      fs.chmodSync(what, mode);
    }
    assert.equal(fs.readFileSync(USERS, 'utf8'), good);
  }
});

test('a good login file is read, an older Version\'s too, and a copy with none gets one', () => {
  assert.equal(start(JSON.stringify({ jwtSecret: 'synthetic-secret', deviceProfiles: true, users: [] })).unreadable, false);
  assert.equal(start(JSON.stringify({ jwtSecret: 'x', users: [{ username: 'é', manifestKey: 'synthetic-link' }] })).unreadable, false);
  assert.equal(JSON.parse(fs.readFileSync(USERS, 'utf8')).users[0].manifests[0].id, 'synthetic-link');
  fs.rmSync(USERS);
  assert.equal(start().unreadable, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(USERS, 'utf8')).users, []);
});
