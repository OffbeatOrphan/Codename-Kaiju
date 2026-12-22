// A page saves its settings with PUT /api/settings (the Results, Playback and Status pages). The POST twin no page
// called is gone: asking it saves nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createSettingsRoutes } from '../../src/routes/settings.ts';
import type { Config } from '../../src/types.ts';

async function withRoutes(run: (ask: (method: string, body: unknown) => Promise<number>, saves: Record<string, any>[]) => Promise<void>) {
  const saves: Record<string, any>[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api', createSettingsRoutes({ config: { play: {} } as unknown as Config, updateSettings: (s) => { saves.push(s); } }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const ask = async (method: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/settings`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await r.arrayBuffer();
    return r.status;
  };
  try { await run(ask, saves); } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

test('PUT /api/settings saves the Ambush choice', async () => {
  await withRoutes(async (ask, saves) => {
    assert.equal(await ask('PUT', { play: { whenToResolve: 'on-tile-selection' } }), 200);
    assert.deepEqual(saves, [{ play: { whenToResolve: 'on-tile-selection' } }]);
  });
});

test('POST /api/settings is not a route: nothing is saved', async () => {
  await withRoutes(async (ask, saves) => {
    assert.equal(await ask('POST', { play: { whenToResolve: 'on-tile-selection' } }), 404);
    assert.deepEqual(saves, []);
  });
});
