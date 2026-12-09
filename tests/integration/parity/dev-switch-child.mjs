// Codename: Kaiju started for dev-switch-tuning.mjs as on a real computer: its config.json written first, in an otherwise
// empty config folder, with the dev switch (`devDiagnostics`) as DEV_SWITCH says ('on' or 'off'), the env the parent
// gave it set before Codename: Kaiju loads, then a play-time world of its own in a new process. It plays the Play entry once and prints, as its last line, how many
// Sources were checked at once: { atOnce }. Codename: Kaiju's startup lines are the rest of its output.
// Env: A4_APP_ROOT, DEV_SWITCH, and any tuning number or user setting the scenario sets.
import fs from 'node:fs';
import http from 'node:http';
import { createPlayTimeWorld } from './play-time-world.mjs';
import { sourcesCheckedAtOnce } from './play-time-scenarios.mjs';
const root = process.env.A4_APP_ROOT;
// A new Codename: Kaiju each time: the stores an earlier start left (its Source memory remembers the same titles) go first.
for (const f of fs.readdirSync(`${root}/config`)) fs.rmSync(`${root}/config/${f}`, { recursive: true, force: true });
fs.writeFileSync(`${root}/config/config.json`, JSON.stringify({ indexers: [], devDiagnostics: process.env.DEV_SWITCH === 'on' }));
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); return 'http://127.0.0.1:' + s.address().port; };
const w = await createPlayTimeWorld({ root, listen });
const atOnce = await sourcesCheckedAtOnce(w);
console.log('DEV SWITCH CHILD RESULT ' + JSON.stringify({ atOnce }));
process.exit(0);
