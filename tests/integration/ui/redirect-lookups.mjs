// Loaded with `node --import` into the real Codename: Kaiju server by the UI world (world.mjs): TMDB's and TVDB's fixed https
// addresses go to the fakes on loopback (UI_WORLD_TMDB, UI_WORLD_TVDB), through both fetch and axios, the two ways
// Codename: Kaiju calls them. Nothing else is touched.
import axios from 'axios';

const to = [
  ['https://api.themoviedb.org', process.env.UI_WORLD_TMDB],
  ['https://api4.thetvdb.com', process.env.UI_WORLD_TVDB],
  // Indexer presets' real addresses, to the key-checking fake indexer ({ "https://api.example": fake }).
  ...Object.entries(JSON.parse(process.env.UI_WORLD_REDIRECTS || '{}')),
].filter(([, fake]) => fake);
const redirect = (url) => to.reduce((u, [real, fake]) => (u.startsWith(real) ? fake + u.slice(real.length) : u), url);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (typeof input === 'string') return realFetch(redirect(input), init);
  if (input instanceof URL) return realFetch(redirect(input.href), init);
  return realFetch(input, init);
};
axios.interceptors.request.use((cfg) => {
  if (cfg.url) cfg.url = redirect(cfg.url);
  return cfg;
});
