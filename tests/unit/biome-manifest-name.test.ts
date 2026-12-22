// Each Biome's /manifest.json carries its own name ("Codename: Kaiju · <Biome name>"),
// with a clean fallback to "Codename: Kaiju" when the profile has no name or cannot be found.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/biome-manifest-name.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createStremioMetaRoutes } from '../../src/addon/stremioRoutes.ts';

async function withManifestServer(
  profiles: Record<string, string | undefined>,
  run: (base: string, baseManifest: { id: string; name: string }) => Promise<void>,
): Promise<void> {
  const baseManifest = { id: 'com.codenamekaiju.addon', name: 'Codename: Kaiju' };
  const app = express();
  const anyWebsite: express.RequestHandler = (_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    next();
  };
  let activeKey: string | undefined;
  const setCtx: express.RequestHandler = (req, _res, next) => {
    activeKey = req.params.manifestKey;
    next();
  };
  const routes = createStremioMetaRoutes({
    manifest: baseManifest,
    resolveBaseUrl: () => 'http://192.168.1.20:1337',
    getContext: () => (activeKey ? { manifestKey: activeKey, baseUrl: 'http://192.168.1.20:1337' } : undefined),
    profileNameOf: (key) => profiles[key],
  });
  app.use('/stremio/:manifestKey', anyWebsite, setCtx, routes);
  app.use('/:manifestKey', anyWebsite, setCtx, routes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${port}`, baseManifest);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

type ManifestBody = { id?: string; name?: string; logo?: string };

test('manifest names each Biome on both /stremio/:key and /:key routes and keeps CORS open', async () => {
  const profiles: Record<string, string | undefined> = {
    'key-mom': "Mom's TV",
    'key-living': 'Living Room',
  };
  await withManifestServer(profiles, async (base, baseManifest) => {
    const momRes = await fetch(`${base}/stremio/key-mom/manifest.json`);
    assert.equal(momRes.status, 200);
    assert.equal(momRes.headers.get('access-control-allow-origin'), '*');
    const mom = await momRes.json() as ManifestBody;
    assert.equal(mom.name, "Codename: Kaiju · Mom's TV");
    assert.equal(mom.logo, 'http://192.168.1.20:1337/icon-512.png');

    const livingRes = await fetch(`${base}/key-living/manifest.json`);
    assert.equal(livingRes.status, 200);
    assert.equal((await livingRes.json() as ManifestBody).name, 'Codename: Kaiju · Living Room');

    // Renaming a Biome updates subsequent manifest responses without mutating the base manifest.
    profiles['key-mom'] = 'Den TV';
    const renamed = await (await fetch(`${base}/stremio/key-mom/manifest.json`)).json() as ManifestBody;
    assert.equal(renamed.name, 'Codename: Kaiju · Den TV');
    assert.equal(baseManifest.name, 'Codename: Kaiju');
  });
});

test('manifest falls back to "Codename: Kaiju" when profile is unnamed, blank, or missing', async () => {
  const profiles: Record<string, string | undefined> = {
    'key-empty': '',
    'key-spaces': '   \t ',
  };
  await withManifestServer(profiles, async (base) => {
    for (const key of ['key-empty', 'key-spaces', 'key-missing']) {
      const m = await (await fetch(`${base}/stremio/${key}/manifest.json`)).json() as ManifestBody;
      assert.equal(m.name, 'Codename: Kaiju', `fallback for ${key}`);
    }
  });
});
