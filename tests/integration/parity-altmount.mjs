// Parity suite against fake AltMount. Application modules are real; the Backend is fake.
// Without the Play entry (the default setup, with it, is parity-play-time-check), proxy delivery.
// Every Source is checked when it is played, so each one gets an NZB the fake news server can answer for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createFakeAltmount } from './parity/fake-altmount.mjs';
import { runParity } from './parity/scenarios.mjs';
import { useFakeNews } from './parity/fake-nntp.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const load = p => import(root + '/dist/' + p + '.js');
const report = { id: 'INT-PARITY-ALTMOUNT-001', backend: 'altmount', boundaries: ['Fake AltMount prepares at once and answers only the stream route and file route', 'Synthetic media bytes, not decodable video'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };
try {
  const backend = await createFakeAltmount(listen);
  const { config, configData } = await load('config/index');
  backend.configure(configData);
  const news = await useFakeNews(configData, config);
  backend.useNews(news);
  const { default: express } = await import(root + '/node_modules/express/index.js');
  const { handleStream } = await load('play/streamHandler');
  const { createPlayStreamRoutes } = await load('routes/play');
  const app = express();
  // A play ends on Codename: Kaiju's side when its answer closes, a moment after the player has its last byte.
  let open = 0, wake = () => {};
  app.use((req, res, next) => { open++; res.once('close', () => { open--; wake(); }); next(); });
  const playsEnded = async () => { while (open) await new Promise(r => { wake = r; }); };
  app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
  const kaiju = await listen(app);
  const results = await runParity({ kaiju, backend, news, playsEnded });
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
