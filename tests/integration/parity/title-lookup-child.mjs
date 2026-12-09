// Codename: Kaiju started again for title-lookup.mjs, as a real restart does with its stores kept: a play-time world of
// its own in a new process, over the parent's Codename: Kaiju folder (its config/ and the stores in it), with fakes of
// its own. It asks one episode's stream list with the TMDB key set and prints, as its last line, what the list asked: {
// names (the indexer's name queries), anilist (AniList's requests) }. Env: A4_APP_ROOT, EPISODE (a Stremio id, e.g.
// tt12343534:3:5).
import http from 'node:http';
import { createPlayTimeWorld } from './play-time-world.mjs';
const root = process.env.A4_APP_ROOT;
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); return 'http://127.0.0.1:' + s.address().port; };
const w = await createPlayTimeWorld({ root, listen });
w.configData.searchConfig = { ...w.configData.searchConfig, tmdbApiKey: w.tmdb.key };
await w.list('series', process.env.EPISODE);
console.log('TITLE LOOKUP CHILD RESULT ' + JSON.stringify({ names: w.indexer.names.map(n => n.q), anilist: w.anilist.asked }));
process.exit(0);
