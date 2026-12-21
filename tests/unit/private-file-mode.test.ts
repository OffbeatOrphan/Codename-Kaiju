// Private 0o600 file modes across replaceFile and every runtime/config writer in src/,
// verifying both newly created files and tightening pre-existing 0o644 files, plus a static guard over src/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import axios from 'axios';
import { replaceFile } from '../../src/utils/replaceFile.ts';
import { startStartupCheck } from '../../src/setup/startupCheck.ts';
import { Updating } from '../../src/setup/updating.ts';
import { HelperRepair } from '../../src/setup/helperRepair.ts';
import { captureLogs } from './capture-logs.ts';
import { REPO_ROOT, redirectConfigDir } from './redirect-config.ts';

const prevUmask = process.umask(0o022);
const redirected = redirectConfigDir('ck-private-mode-');
const { tmpDir, real } = redirected;

after(() => {
  redirected.restore();
  process.umask(prevUmask);
});

const modeOf = (filePath: string) => real.statSync(filePath).mode & 0o777;

function writeLoose(filePath: string, content: string): void {
  real.mkdirSync(path.dirname(filePath), { recursive: true });
  real.writeFileSync(filePath, content, { mode: 0o644 });
  real.chmodSync(filePath, 0o644);
  assert.equal(modeOf(filePath), 0o644);
}

test('replaceFile defaults to 0o600 and tightens pre-existing 0o644 files to 0o600', () => {
  const fresh = path.join(tmpDir, 'replace-fresh.json');
  replaceFile(fresh, '{"ok":true}');
  assert.equal(modeOf(fresh), 0o600, 'new file created via replaceFile defaults to 0o600');

  const loose = path.join(tmpDir, 'replace-loose.json');
  writeLoose(loose, '{"old":true}');

  replaceFile(loose, '{"tight":true}', 0o600);
  assert.equal(modeOf(loose), 0o600, 'existing 0o644 file tightened to 0o600 on overwrite');
});

test('runtime config/state writers create 0o600 files and tighten pre-existing 0o644 files', async () => {
  // plays.json (pressOf + clearPlays)
  const playsPath = path.join(tmpDir, 'plays.json');
  const { clearPlays, pressOf } = await import('../../src/status/plays.ts');
  writeLoose(playsPath, '{"plays":[]}');
  pressOf({ key: 'k1', title: 'Film (2025)', releases: ['Film.2025.1080p'], fresh: true }).played('Film.2025.1080p', 'Idx');
  assert.equal(modeOf(playsPath), 0o600, 'plays.json tightened to 0o600 on record');
  writeLoose(playsPath, '{"plays":[]}');
  clearPlays();
  assert.equal(modeOf(playsPath), 0o600, 'plays.json tightened to 0o600 on clearPlays');

  // search-memory.json
  const searchMemoryPath = path.join(tmpDir, 'search-memory.json');
  const { playedFrom } = await import('../../src/play/searchMemory.ts');
  writeLoose(searchMemoryPath, '{}');
  playedFrom({ show: 'tt1234567', type: 'series' }, { title: 'Show.S01E01', foundBy: ['name:tmdb:season "Alt Show"'] });
  assert.equal(modeOf(searchMemoryPath), 0o600, 'search-memory.json tightened to 0o600');

  // healthy-nzbs.json & dead-nzbs.json
  const readyPath = path.join(tmpDir, 'healthy-nzbs.json');
  const deadPath = path.join(tmpDir, 'dead-nzbs.json');
  const { saveCacheToDisk } = await import('../../src/play/sourceMemory.ts');
  writeLoose(readyPath, '{}');
  writeLoose(deadPath, '{}');
  saveCacheToDisk();
  assert.equal(modeOf(readyPath), 0o600, 'healthy-nzbs.json tightened to 0o600');
  assert.equal(modeOf(deadPath), 0o600, 'dead-nzbs.json tightened to 0o600');

  // regeneration-groups.json
  const regenPath = path.join(tmpDir, 'regeneration-groups.json');
  const { createRegenerationGroup } = await import('../../src/play/regeneration.ts');
  writeLoose(regenPath, '[]');
  createRegenerationGroup('g1', [], { sessionKey: 'k1:movie:tt1234567::', type: 'movie', imdbId: 'tt1234567' });
  assert.equal(modeOf(regenPath), 0o600, 'regeneration-groups.json tightened to 0o600');

  // play-sessions.json
  const sessionsPath = path.join(tmpDir, 'play-sessions.json');
  const { endProfileSessions } = await import('../../src/play/playEntry.ts');
  writeLoose(sessionsPath, '[]');
  endProfileSessions('profile-key');
  assert.equal(modeOf(sessionsPath), 0o600, 'play-sessions.json tightened to 0o600');

  // stream-links.jsonl (fresh creation AND append tightening a pre-existing 0o644 file)
  const linksPath = path.join(tmpDir, 'stream-links.jsonl');
  const { linkRefsOf } = await import('../../src/play/streamLinks.ts');
  real.rmSync(linksPath, { force: true });
  linkRefsOf([{ nzbUrl: 'https://idx.example/get?id=fresh', title: 'Fresh.2025.1080p', indexerName: 'Idx' }]);
  assert.equal(modeOf(linksPath), 0o600, 'newly created stream-links.jsonl gets 0o600');
  writeLoose(linksPath, '');
  linkRefsOf([{ nzbUrl: 'https://idx.example/get?id=append', title: 'Append.2025.1080p', indexerName: 'Idx' }]);
  assert.equal(modeOf(linksPath), 0o600, 'stream-links.jsonl tightened to 0o600 on append');

  // playing
  const playingPath = path.join(tmpDir, 'playing');
  const { videoSending } = await import('../../src/play/playingFile.ts');
  writeLoose(playingPath, 'old\n');
  const stopPlaying = videoSending();
  try {
    assert.equal(modeOf(playingPath), 0o600, 'playing file tightened to 0o600');
  } finally {
    stopPlaying();
  }

  // stats.json
  const statsPath = path.join(tmpDir, 'stats.json');
  const { trackQuery } = await import('../../src/statsTracker.ts');
  writeLoose(statsPath, '{}');
  trackQuery('Idx', true, 100, 5);
  assert.equal(modeOf(statsPath), 0o600, 'stats.json tightened to 0o600');

  // startup-check.json
  const startupDir = fs.mkdtempSync(path.join(tmpDir, 'startup-'));
  const startupFile = path.join(startupDir, 'startup-check.json');
  writeLoose(startupFile, '{}');
  await captureLogs(() => startStartupCheck({
    configDir: startupDir,
    version: '0.5.1',
    settingsLost: () => null,
    altmount: async () => ({ ok: true, message: '' }),
    providerLogin: () => null,
    testLogin: async () => ({ ok: true, message: '' }),
  }));
  assert.equal(modeOf(startupFile), 0o600, 'startup-check.json tightened to 0o600');

  // updating.ts: ask() (with stale 0o644 .update-request.part + update-request) and keep() (update-click.json)
  const updateDir = fs.mkdtempSync(path.join(tmpDir, 'updating-'));
  const reqPart = path.join(updateDir, '.update-request.part');
  const reqFile = path.join(updateDir, 'update-request');
  const clickFile = path.join(updateDir, 'update-click.json');
  writeLoose(reqPart, 'stale\n');
  writeLoose(reqFile, 'old\n');
  writeLoose(clickFile, '{}');
  const updating = new Updating({
    configDir: updateDir,
    running: '0.5.1',
    playing: () => false,
    fetchFreshHelper: async () => 'v0.5.2',
    repairLine: () => '',
    hideInLine: () => {},
  });
  updating.updateTo('0.5.2');
  assert.equal(modeOf(reqFile), 0o600, 'update-request tightened to 0o600 even with stale 0o644 .part');
  assert.equal(modeOf(clickFile), 0o600, 'update-click.json tightened to 0o600');

  // helperRepair.ts: fetchFreshHelper() (new-helper/*) and look() (helper-repair.json)
  const repairDir = fs.mkdtempSync(path.join(tmpDir, 'repair-'));
  const releaseServer = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${(releaseServer.address() as { port: number }).port}`;
    if (req.url === '/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        tag_name: 'v0.5.2',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'codename_kaiju.py', browser_download_url: `${base}/codename_kaiju.py` },
          { name: 'codename-kaiju-version.json', browser_download_url: `${base}/codename-kaiju-version.json` },
          { name: 'codename-kaiju-version.json.sig', browser_download_url: `${base}/codename-kaiju-version.json.sig` },
        ],
      }]));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(`synthetic ${req.url}`);
  });
  await new Promise<void>(r => releaseServer.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${(releaseServer.address() as { port: number }).port}`;
    real.writeFileSync(path.join(repairDir, 'newest-version.json'), JSON.stringify({ place: `${base}/releases` }));
    real.writeFileSync(path.join(repairDir, 'helper-alive'), 'alive\n');
    const stateFile = path.join(repairDir, 'helper-repair.json');
    writeLoose(stateFile, '{}');
    const repair = new HelperRepair(repairDir, '0.5.1');
    await repair.fetchFreshHelper();
    for (const name of ['codename_kaiju.py', 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig']) {
      assert.equal(modeOf(path.join(repairDir, 'new-helper', name)), 0o600, `new-helper/${name} gets 0o600`);
    }
    // Exercise look() persisting helper-repair.json over the pre-existing 0o644 file
    await captureLogs(async () => {
      for (let i = 0; i < 11; i++) await (repair as any).look();
    });
    assert.equal(modeOf(stateFile), 0o600, 'helper-repair.json tightened to 0o600');
  } finally {
    releaseServer.closeAllConnections();
    await new Promise<void>(r => releaseServer.close(() => r()));
  }

  // anilist.ts (config/anime-db/anilist-seasons.json) & animeDatabase.ts (config/anime-db/fribb.json)
  const anilistPath = path.join(tmpDir, 'anime-db', 'anilist-seasons.json');
  const fribbPath = path.join(tmpDir, 'anime-db', 'fribb.json');
  writeLoose(anilistPath, '{}');
  writeLoose(fribbPath, '[]');
  const postSpy = mock.method(axios, 'post', async () => ({ data: { data: { Page: { media: [] } } } }));
  const getSpy = mock.method(axios, 'get', async (url: string) => {
    if (String(url).includes('anime-list-full.json')) return { data: [{ anidb_id: 1, mal_id: 1, imdb_id: 'tt1234567' }] };
    throw new Error('offline stub');
  });
  try {
    const { anilistSeason } = await import('../../src/anime/anilist.ts');
    const { initAnimeDatabase } = await import('../../src/anime/animeDatabase.ts');
    await captureLogs(async () => {
      await anilistSeason('tt9999999', 'Synthetic Anime', '2025', 'TV', 0);
      await initAnimeDatabase();
    });
    assert.equal(modeOf(anilistPath), 0o600, 'anilist-seasons.json tightened to 0o600');
    assert.equal(modeOf(fribbPath), 0o600, 'fribb.json tightened to 0o600');
  } finally {
    postSpy.mock.restore();
    getSpy.mock.restore();
  }
});

test('every file write call in src/ enforces private 0o600 mode', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of real.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const text = real.readFileSync(full, 'utf8') as string;
        const rel = path.relative(REPO_ROOT, full);
        if (rel === 'src/utils/replaceFile.ts') continue;
        const lines = text.split('\n');
        lines.forEach((line, idx) => {
          const snippet = lines.slice(idx, idx + 8).join('\n');
          if (/\b(?:writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream)\s*\(/.test(line)) {
            if (!/mode:\s*0o600/.test(snippet)) offenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
          }
          if (/\bopenSync\s*\(/.test(line) && !/O_RDONLY/.test(snippet) && !/0o600/.test(snippet)) {
            offenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
          }
          const replaceMatch = /\breplaceFile\s*\(([^)]+)\)/.exec(line);
          if (replaceMatch) {
            const explicitOctal = replaceMatch[1].match(/0o[0-7]{3,4}/);
            if (explicitOctal && explicitOctal[0] !== '0o600') {
              offenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
            }
          }
        });
      }
    }
  };
  walk(path.join(REPO_ROOT, 'src'));
  assert.deepEqual(offenders, [], `Found file writes without mode 0o600:\n${offenders.join('\n')}`);
});
