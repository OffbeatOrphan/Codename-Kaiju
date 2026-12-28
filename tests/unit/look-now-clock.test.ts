// What came of Check now, through /api/version and the settings folder, when the computer's clock went back since the
// last look: the helper's files hold times that lie ahead of the click.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/look-now-clock.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createVersionRoutes } from '../../src/routes/version.js';
import { LookNow } from '../../src/setup/lookNow.js';

const AHEAD = '2027-01-15T08:02:05Z', CLICKED = '2027-01-14T22:02:35Z', LATER = '2027-01-14T23:02:35Z';

async function withPage(run: (page: {
  put: (name: string, value: object) => void;
  click: () => Promise<string>;
  look: () => Promise<{ lookedAt: string; state?: string }>;
}) => Promise<void>) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-look-now-clock-'));
  const app = express();
  app.use(express.json());
  app.use('/api/version', createVersionRoutes({
    running: '0.1.1', before: () => undefined, playing: () => false, newest: () => null, notNow: () => undefined, saveNotNow: () => {},
    updating: { view: () => null, last: () => null, updateTo: () => {}, goBackTo: () => {}, goOn: () => {}, close: () => {} },
    looking: new LookNow(folder),
  }));
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/version`;
  try {
    await run({
      put: (name, value) => fs.writeFileSync(path.join(folder, name), JSON.stringify(value)),
      click: async () => {
        const r = await fetch(base + '/look', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(r.status, 200);
        const request = path.join(folder, 'look-request'), id = fs.readFileSync(request, 'utf8').slice('look now '.length).trim();
        fs.rmSync(request); // as the helper does
        return id;
      },
      look: async () => ((await (await fetch(base)).json()) as { look: { lookedAt: string; state?: string } }).look,
    });
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}
const told = (lookedAt: string) => ({ version: null, notes: '', lookedAt, place: 'https://example.invalid/releases' });

test('a look that failed is told though the last one that worked is ahead of the clock, until a later one works', async () => {
  await withPage(async ({ put, click, look }) => {
    put('newest-version.json', told(AHEAD));
    const request = await click();
    put('look-answer.json', { request, found: 'failed', version: null, lookedAt: CLICKED });
    assert.deepEqual(await look(), { lookedAt: AHEAD, state: 'failed' });
    put('newest-version.json', told(LATER));
    assert.deepEqual(await look(), { lookedAt: LATER }, 'a later look goes over it');
  });
});

test('the answer to the click before is never told for the next one', async () => {
  await withPage(async ({ put, click, look }) => {
    put('newest-version.json', told(CLICKED));
    const request = await click();
    put('look-answer.json', { request, found: 'none', version: null, lookedAt: CLICKED });
    assert.equal((await look()).state, 'none');
    await click();
    assert.equal((await look()).state, 'looking');
  });
});
