// A config.json that is there but can't be read (cut off, damaged, not a settings file) is never taken for a new copy and
// never written over: it is left as it is, a copy of it is kept beside it, and every save is refused. One that only lacks
// its `indexers` is a good one: Codename: Kaiju starts with it and keeps everything else in it.
// Each start is a process of its own over a throwaway copy of src/, whose config folder is its own (config.json's place is
// told from where schema.ts lies), so the real files are written by the real startup and the repo's config/ is never touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-config-unreadable-'));
fs.cpSync(path.join(repo, 'src'), path.join(app, 'src'), { recursive: true });
for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(repo, f), path.join(app, f));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
after(() => fs.rmSync(app, { recursive: true, force: true }));

const FOLDER = path.join(app, 'config'), CONFIG = path.join(FOLDER, 'config.json');
beforeEach(() => fs.rmSync(FOLDER, { recursive: true, force: true }));

const write = (text: string) => {
  fs.mkdirSync(FOLDER, { recursive: true });
  fs.writeFileSync(CONFIG, text);
};
const copies = () => fs.readdirSync(FOLDER).filter(f => f.startsWith('config.json.')).sort();

interface Started { refused: string | null; indexers: { name: string }[]; saved: string; emptied: boolean; emptiedWithNoLogin: boolean }

/** Loads the settings as the server does, saves them once, and says how that went. Fails when the start crashes. */
function start(env: Record<string, string> = {}): Started & { log: string } {
  const code = `
    const c = await import('./src/config/index.ts');
    const { settingsEmptied } = await import('./src/setup/setupState.ts');
    const emptied = settingsEmptied(true), emptiedWithNoLogin = settingsEmptied(false);
    let saved = 'saved';
    try { c.saveConfigFile(c.configData); } catch (e) { saved = e.message; }
    console.log('RESULT ' + JSON.stringify({ refused: c.configUnreadable(), indexers: c.config.indexers, saved, emptied, emptiedWithNoLogin }));`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(INDEXER_|HEALTH_CHECK_|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)));
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: app, env: { ...clean, ...env }, encoding: 'utf8' });
  const line = r.stdout.split('\n').find(l => l.startsWith('RESULT '));
  assert.ok(r.status === 0 && line, `the start crashed (${r.status}):\n${r.stdout}${r.stderr}`);
  return { ...JSON.parse(line.slice('RESULT '.length)), log: r.stdout.replace(line, '') + r.stderr };
}

const KEY = 'synthetic-indexer-key';
const INDEXER = { name: 'Mine', url: 'http://127.0.0.1:9/api', apiKey: KEY, enabled: true };
const GOOD = { indexers: [INDEXER], searchConfig: { tmdbApiKey: 'synthetic-tmdb-key' }, altmountCategory: 'mine', baseUrl: 'http://tv.example:1337', setupFinished: true };

const DAMAGED: [string, string][] = [
  ['cut off in the middle', JSON.stringify(GOOD).slice(0, 60)],
  ['cut off one letter before its end', JSON.stringify(GOOD).slice(0, -1)],
  ['empty', ''],
  ['only spaces', ' \n'],
  ['not JSON', `{"apiKey": ${KEY}}`],
  ['null', 'null'],
  ['a list', '[]'],
  ['a text', '"settings"'],
  ['one whose indexers are no list', JSON.stringify({ ...GOOD, indexers: { Mine: INDEXER } })],
];
for (const [what, text] of DAMAGED) {
  test(`a config.json that is ${what} is kept as it is, with a copy beside it, and never saved over`, () => {
    write(text);
    const s = start();
    assert.match(s.refused ?? '', /can't read its settings file, config\/config\.json/);
    assert.match(s.saved, /can't read its settings file/, 'a save is refused');
    assert.equal(fs.readFileSync(CONFIG, 'utf8'), text, 'the file is as it was');
    assert.equal(copies().length, 1, String(copies()));
    const copy = path.join(FOLDER, copies()[0]);
    assert.equal(fs.readFileSync(copy, 'utf8'), text, 'the copy holds the same');
    assert.equal(fs.statSync(copy).mode & 0o777, 0o600, 'only its user can read the copy');
    assert.ok(s.refused!.includes(copies()[0]), 'the words name the copy');
    assert.ok(!s.log.includes('synthetic'), `no key of it is in the log: ${s.log}`);
  });
}

test('bytes that are no text are copied as they are', () => {
  fs.mkdirSync(FOLDER, { recursive: true });
  const bytes = Buffer.from([0x7b, 0xff, 0x00, 0xfe, 0x7d]);
  fs.writeFileSync(CONFIG, bytes);
  assert.ok(start().refused);
  assert.ok(fs.readFileSync(CONFIG).equals(bytes), 'the file is as it was');
  assert.ok(fs.readFileSync(path.join(FOLDER, copies()[0])).equals(bytes), 'the copy holds the same bytes');
});

test('a password saved in another encoding is not silently changed: the file is refused', () => {
  fs.mkdirSync(FOLDER, { recursive: true });
  const bytes = Buffer.from(JSON.stringify({ ...GOOD, altmountCategory: 'é' }), 'latin1');
  fs.writeFileSync(CONFIG, bytes);
  assert.ok(start().refused);
  assert.ok(fs.readFileSync(CONFIG).equals(bytes), 'the file is as it was');
});

test('a config.json that can\'t be opened is refused and left alone, with no copy promised', t => {
  write(JSON.stringify(GOOD));
  fs.chmodSync(CONFIG, 0);
  if (process.getuid?.() === 0) return t.skip('root opens every file');
  const s = start();
  fs.chmodSync(CONFIG, 0o600);
  assert.ok(s.refused);
  assert.doesNotMatch(s.refused, /copy/);
  assert.match(s.saved, /can't read its settings file/);
  assert.deepEqual(JSON.parse(fs.readFileSync(CONFIG, 'utf8')), GOOD);
  assert.deepEqual(copies(), []);
});

test('a folder in config.json\'s place is refused and left alone', () => {
  fs.mkdirSync(CONFIG, { recursive: true });
  const s = start();
  assert.ok(s.refused);
  assert.match(s.saved, /can't read its settings file/);
  assert.ok(fs.statSync(CONFIG).isDirectory());
});

test('restarts with the same damaged file keep one copy; another damaged file gets its own', () => {
  write('{"first');
  start();
  start();
  assert.equal(copies().length, 1, String(copies()));
  write('{"second');
  start();
  assert.deepEqual(copies().map(f => fs.readFileSync(path.join(FOLDER, f), 'utf8')).sort(), ['{"first', '{"second']);
});

test('indexers set in the environment are not saved over a damaged config.json, and do not crash the start', () => {
  write('{"cut');
  const s = start({ INDEXER_URL: 'http://127.0.0.1:9/api', INDEXER_API_KEY: KEY });
  assert.ok(s.refused);
  assert.equal(fs.readFileSync(CONFIG, 'utf8'), '{"cut');
  assert.doesNotMatch(s.log, /✅/, 'nothing is said to be saved');
});

const { indexers: _none, ...WITHOUT } = GOOD;
for (const [what, config] of [['without indexers', WITHOUT], ['whose indexers are null', { ...WITHOUT, indexers: null }]] as const) {
  test(`a good config.json ${what} starts, and every other setting in it is kept`, () => {
    write(JSON.stringify(config));
    const s = start();
    assert.deepEqual([s.refused, s.saved, s.indexers], [null, 'saved', []]);
    const kept = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    for (const [k, v] of Object.entries(WITHOUT)) assert.deepEqual(kept[k], v, k);
    assert.deepEqual(copies(), []);
  });
}

test('indexers in the environment fill a config.json with none, and not one that has one', () => {
  const env = { INDEXER_URL: 'http://127.0.0.1:9/a,http://127.0.0.1:9/b' };
  write(JSON.stringify(WITHOUT));
  assert.deepEqual(start(env).indexers.map(i => i.name), ['Indexer 1', 'Indexer 2']);
  assert.deepEqual(JSON.parse(fs.readFileSync(CONFIG, 'utf8')).searchConfig, GOOD.searchConfig, 'the other settings stay');
  write(JSON.stringify(GOOD));
  assert.deepEqual(start(env).indexers.map(i => i.name), ['Mine']);
});

test('a new copy with no config.json still gets one', () => {
  const s = start();
  assert.deepEqual([s.refused, s.saved], [null, 'saved']);
  assert.deepEqual(JSON.parse(fs.readFileSync(CONFIG, 'utf8')).indexers, []);
});

test('settings count as emptied only when a set-up copy holds nothing of the viewer\'s', () => {
  const emptied = (config: object, env = {}) => { write(JSON.stringify(config)); return start(env).emptied; };
  write('{"indexers":[]}');
  assert.equal(start().emptiedWithNoLogin, false, 'a new copy, with no login yet');
  assert.equal(emptied({ indexers: [], healthChecks: {} }, { HEALTH_CHECK_NNTP_HOST: 'news.example' }), true, 'HEALTH_CHECK_NNTP_HOST is ignored');
  assert.equal(emptied({ indexers: [], searchConfig: { tvdbApiKey: 'synthetic-tvdb-key' } }), false, 'a TVDB key');
  assert.equal(emptied({}), true, 'nothing at all');
  assert.equal(emptied({ indexers: [] }), true, 'the default a missing config.json is made as');
  assert.equal(emptied({ indexers: [INDEXER] }), false, 'one indexer');
  assert.equal(emptied({ indexers: [], searchConfig: { tmdbApiKey: 'synthetic-tmdb-key' } }), false, 'a TMDB key');
  assert.equal(emptied({ indexers: [], healthChecks: { providers: [{ id: 'a', name: 'News', host: 'news.example', port: 563, useTLS: true, username: 'u', password: 'p', enabled: true, type: 'pool' }] } }), false, 'a provider');
  assert.equal(emptied({ indexers: [], setupFinished: false }), false, 'a new copy whose setup is under way');
});

test('a saved indexer entry whose name is not text is normalized to text on load', () => {
  write(JSON.stringify({
    ...GOOD,
    indexers: [
      { ...INDEXER, name: 123 },
      { ...INDEXER, name: true },
      { ...INDEXER, name: null },
      { ...INDEXER, name: { label: 'odd' } },
      'not-an-entry',
    ],
  }));
  const s = start();
  assert.equal(s.refused, null);
  assert.deepEqual(
    s.indexers.map(i => i.name),
    ['123', 'true', '(unknown)', '(unknown)'],
  );
  assert.ok(s.indexers.every(i => typeof i.name === 'string'));
});
