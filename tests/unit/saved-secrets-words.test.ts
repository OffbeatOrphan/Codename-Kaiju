// What a message of the settings may name: an approved address whole, though a word of it is also a saved password, and
// that password nowhere else. The routes themselves are asked by tests/integration/saved-secrets.mjs.
// Run: node --import tsx --test tests/unit/saved-secrets-words.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { noSavedSecretsInWords } from '../../src/config/savedSecrets.ts';
import { configData } from '../../src/config/index.ts';

const saved = { approvedAddresses: configData.approvedAddresses, healthChecks: configData.healthChecks, altmountApiKey: configData.altmountApiKey, altmountUrl: configData.altmountUrl, altmountBuiltIn: configData.altmountBuiltIn };
after(() => { Object.assign(configData, saved); });

/** The message as a route's answer gives it, with this password saved and these addresses approved. */
function said(message: string, password: string, approved?: string[]): string {
  configData.healthChecks = { providers: [{ id: 'p', name: 'P', host: 'news.example', port: 563, useTLS: true, username: 'synthetic-user', password, enabled: true, type: 'pool' }] };
  configData.approvedAddresses = approved;
  let sent: { message?: string } = {};
  const res = { json: (body: { message?: string }) => { sent = body; } } as unknown as Response;
  noSavedSecretsInWords({} as Request, res, () => {});
  res.json({ message });
  return sent.message ?? '';
}

test('an approved address is named whole, though a word of it is the saved password', () => {
  const words = 'Approved: these settings open at kaiju.example.net too.';
  assert.equal(said(words, 'kaiju', ['kaiju.example.net']), words);
  assert.equal(said('Open http://kaiju.example.net/account.', 'kaiju', ['kaiju.example.net']), 'Open http://kaiju.example.net/account.');
});

test('the password itself is still taken out, beside an approved address too', () => {
  assert.equal(said('At kaiju.example.net the password kaiju was refused.', 'kaiju', ['kaiju.example.net']), 'At kaiju.example.net the password ••• was refused.');
  assert.equal(said('http://kaiju:kaiju@kaiju.example.net/?k=kaiju', 'kaiju', ['kaiju.example.net']), 'http://•••:•••@kaiju.example.net/?k=•••');
  assert.equal(said('At other.kaiju.example.net', 'kaiju', ['kaiju.example.net']), 'At other.•••.example.net', 'an address not approved');
  assert.equal(said('At kaiju.example.net', 'kaiju'), 'At •••.example.net', 'none approved');
});

test('a password that is, or holds, an approved address is taken out', () => {
  assert.equal(said('Refused: laptop:8080', 'laptop:8080', ['laptop:8080']), 'Refused: •••');
  assert.equal(said('Refused: laptop:8080-long-one', 'laptop:8080-long-one', ['laptop:8080']), 'Refused: •••');
  assert.equal(said('Refused: my-laptop:8080-long', 'my-laptop:8080-long', ['laptop:8080']), 'Refused: •••');
});

test('a password written in base64 or in small-letter address signs is taken out too', () => {
  assert.equal(said(`Refused: Basic ${Buffer.from('a/long+password').toString('base64')}`, 'a/long+password'), 'Refused: Basic •••');
  assert.equal(said('Refused: a%2flong%2bpassword', 'a/long+password'), 'Refused: •••');
});

test('what an upgraded config still holds of AltMount is taken out too: its key, its address\'s login, its built-in login', () => {
  Object.assign(configData, {
    altmountApiKey: 'synthetic-old-key', altmountUrl: 'http://old-user:synthetic-old-login@altmount.example:8080',
    altmountBuiltIn: { username: 'kaiju', password: 'synthetic-built-in' },
  });
  assert.equal(said('Refused: synthetic-old-key, synthetic-old-login, synthetic-built-in', 'unrelated-password'), 'Refused: •••, •••, •••');
});

test('loginError and login_error fields inside nested API answers have saved secrets scrubbed in every encoded form', () => {
  configData.healthChecks = {
    providers: [{ id: 'p', name: 'P', host: 'news.example', port: 563, useTLS: true, username: 'synthetic-user', password: 'a/secret+password', enabled: true, type: 'pool' }],
  };
  configData.approvedAddresses = ['kaiju.example.net'];
  let sent: any = {};
  const res = { json: (body: unknown) => { sent = body; } } as unknown as Response;
  noSavedSecretsInWords({} as Request, res, () => {});
  res.json({
    ok: true,
    reactor: {
      loginError: `At kaiju.example.net login failed for a/secret+password and a%2fsecret%2bpassword`,
      providers: [{ login_error: `Basic ${Buffer.from('a/secret+password').toString('base64')}` }],
    },
  });
  assert.equal(sent.reactor.loginError, 'At kaiju.example.net login failed for ••• and •••');
  assert.equal(sent.reactor.providers[0].login_error, 'Basic •••');
});
