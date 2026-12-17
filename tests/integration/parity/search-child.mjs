// One Codename: Kaiju process for search-old-config.mjs: it loads root/config/config.json as the parent wrote it (startup's
// migrations run on load), asks for one episode's stream list through the addon, and prints what the player got as
// its last line ({ streams: [[name, title]], binge: [bingeGroup] }). TVDB and Cinemeta are sent to the parent's fakes on loopback.
// Env: A4_APP_ROOT, FAKE_TVDB, FAKE_CINEMETA, EPISODE (a Stremio id, e.g. tt7000001:1:1).
const root = process.env.A4_APP_ROOT;
const { default: axios } = await import(root + '/node_modules/axios/index.js');
axios.interceptors.request.use(cfg => {
  cfg.url = cfg.url?.replace('https://api4.thetvdb.com', process.env.FAKE_TVDB).replace('https://v3-cinemeta.strem.io', process.env.FAKE_CINEMETA);
  return cfg;
});
await import(root + '/dist/config/index.js');
const { default: addon } = await import(root + '/dist/addon/index.js');
const { requestContext } = await import(root + '/dist/requestContext.js');
// The list goes out on the first sure Source of any search: what the player gets once every search is in is the next list.
let wentEarly = false, cameLate;
const late = new Promise(r => { cameLate = r; });
const log = console.log;
console.log = (...a) => {
  if (String(a[0]).includes('goes out while a search is still out')) wentEarly = true;
  if (String(a[0]).includes('Late answer for series')) cameLate();
  log(...a);
};
const list = () => requestContext.run({ baseUrl: 'http://127.0.0.1:1', pathPrefix: '/stremio', manifestKey: 'synthetic-manifest' },
  () => addon.get('stream', 'series', process.env.EPISODE));
let out = await list();
if (wentEarly) { await late; out = await list(); }
console.log('SEARCH CHILD RESULT ' + JSON.stringify({ streams: out.streams.map(s => [s.name, s.title]), binge: out.streams.map(s => s.behaviorHints?.bingeGroup) }));
process.exit(0);
