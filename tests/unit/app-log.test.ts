// What the app's log gets of a line, beyond what an evening writes (tests/integration/app-log.mjs reads the real server's):
// the forms a saved word is written in, short words, addresses, names no call marked, and an error nothing caught.
// Run: npm run test:unit
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { aboutTitle, bindDetailedLog, cleanLog, keepOutOfLog, named } from '../../src/utils/appLog.ts';

const settings = {
  indexers: [{ name: 'Some indexer', url: 'https://indexer.example/api', apiKey: 'kept/indexer+key' }],
  healthChecks: { providers: [{ host: 'news.example', username: 'news-account', password: 'pw7' }, { username: 'true', password: 'false' }] },
  proxyUrl: 'http://proxy-account:proxy%20secret@10.0.0.9:8888',
};
const KEY = '0f9c1a52-7f0e-4c1e-9a53-5f4d2b1c7e10';
keepOutOfLog(() => ({ settings, installKeys: [KEY] }));
const withDetailed = (on: boolean) => bindDetailedLog(() => on);
afterEach(() => withDetailed(false));

for (const on of [false, true]) {
  test(`a saved word is taken out in every form it is written in (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    const basic = Buffer.from('news-account:pw7').toString('base64');
    for (const written of ['kept/indexer+key', 'kept%2Findexer%2Bkey', 'kept%2findexer%2bkey', Buffer.from('kept/indexer+key').toString('base64'), 'proxy secret', 'proxy%20secret', 'proxy+secret']) {
      assert.equal(cleanLog(`it said ${written} then`), 'it said *** then');
    }
    assert.equal(cleanLog(`Authorization: Basic ${basic}`), 'Authorization: Basic ***');
    assert.equal(cleanLog('Authorization: Bearer abc.def-ghi'), 'Authorization: Bearer ***');
    assert.doesNotMatch(cleanLog('"http://proxy-account:other-word@10.0.0.9:8888/x"'), /proxy-account|other-word/);
  });

  test(`a bare URL username without a password is taken out (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    keepOutOfLog(() => ({ settings: { proxyUrl: 'http://secretuser@proxy:8080' } }));
    assert.equal(cleanLog('proxy rejected secretuser'), 'proxy rejected ***');
  });

  test(`a URL query parameter value is taken out when echoed standalone (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    keepOutOfLog(() => ({ settings: { indexerUrl: 'https://idx.example/api?key=secretqueryval&sig=AbCdEf+GhIj/KlMn==' } }));
    assert.equal(cleanLog('upstream refused secretqueryval and AbCdEf+GhIj/KlMn=='), 'upstream refused *** and ***');
  });

  test(`a URL username with a password is hidden only with Field Notes off (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    keepOutOfLog(() => ({ settings: { proxyUrl: 'http://proxyloginuser:proxyloginpass@proxy:8080' } }));
    assert.equal(cleanLog('proxy login proxyloginuser with proxyloginpass'), `proxy login ${on ? 'proxyloginuser' : '<name>'} with ***`);
  });

  test(`a short password is taken out where it stands alone, and a step line stays readable (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    assert.equal(cleanLog('login pw7, not spw7x'), 'login ***, not spw7x');
    const line = cleanLog('[KAIJU-STEP] {"step":"play_check","source":"false","ms":7,"ok":true,"t":"2026-12-18T10:00:00.000Z","status":"pw7 refused"}\n');
    assert.deepEqual(JSON.parse(line.slice(13)), { step: 'play_check', source: '***', ms: 7, ok: true, t: '2026-12-18T10:00:00.000Z', status: '*** refused' });
  });

  test(`a key changed a moment ago stays out (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    const changing = { apiKey: 'the-old-key-of-it' };
    keepOutOfLog(() => ({ settings: changing }));
    cleanLog('a line');
    changing.apiKey = 'the-new-key-of-it';
    assert.equal(cleanLog('the-old-key-of-it the-new-key-of-it'), '*** ***');
  });

  test(`no address keeps what follows its path, nor JSON its quoted text (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    const path = on ? '/getnzb/abc' : '';
    assert.equal(cleanLog('from https://indexer.example/getnzb/abc?id=1&r=unsaved now'), `from https://indexer.example${path}${on ? '?***' : ''} now`);
    assert.equal(cleanLog('from https://indexer.example/getnzb/abc&id=1&r=unsaved now'), `from https://indexer.example${path}${on ? '?***' : ''} now`);
    assert.equal(cleanLog('GET /api/status?fresh=1 failed'), 'GET /api/status?*** failed');
    assert.doesNotMatch(cleanLog(`[${KEY}:movie:x::] /stremio/11111111-2222-3333-4444-555555555555/manifest.json`), /0f9c1a52|11111111-/);
    assert.equal(cleanLog(`SyntaxError: Unexpected token 'b', ..."Key":"unsaved", broken" is not valid JSON`), `SyntaxError: Unexpected token 'b', what was sent is not valid JSON`);
  });
}

test('with Field Notes off, a name no call marked is taken out by how it reads', () => {
  for (const [line, want] of [
    ['could not read Some.Film.2019.1080p.BluRay.x264-GRP here', 'could not read <name> here'],
    ['AltMount: /complete/Some Film 2019/Some Film.mkv is gone', 'AltMount: /<name> is gone'],
    ['No file is S01E02: its one video is an extra (Some Show Extras.mkv)', 'No file is S01E02: its one video is an extra (<name>)'],
    ['no record of tt1234567, tvdb:81189 id=55', 'no record of <id>, tvdb:<id> id=<id>'],
    ['signed in: news-account', 'signed in: <name>'],
    ['could not process the Source: {"error":"bad Some Film"}', 'could not process the Source: {…}'],
  ]) assert.equal(cleanLog(line), want);
  withDetailed(true);
  assert.equal(cleanLog('Some.Film.2019.1080p.BluRay.x264-GRP tt1234567'), 'Some.Film.2019.1080p.BluRay.x264-GRP tt1234567');
});

test('with Field Notes off, what helps find a fault stays', () => {
  for (const line of [
    '    at file:///app/dist/play/streamHandler.js:120:7', '🚀 Codename: Kaiju 0.4.0 is running at http://192.168.1.20:1337', '  ✅ NZB downloaded (532 bytes)',
    '⏱️  Title lookup: TMDB missed its 2 s', 'Error: connect ECONNREFUSED 10.0.0.9:8888', '2026-12-18T10:00:00.000Z', '',
  ]) assert.equal(cleanLog(line), line);
});

test('a step line with Field Notes off keeps its numbers and the app\'s own words, and nothing else', () => {
  const step = { step: 'search', source: 'Some indexer', ms: 3, ok: true, t: '2026-12-18T10:00:00.000Z', ref: 'tt1234567', title: 'Some Film', releases: [{ name: 'Some Film x', sure: true }], page: 2, reason: 'timeout' };
  const line = cleanLog(`[KAIJU-STEP] ${JSON.stringify(step)}`);
  assert.deepEqual(JSON.parse(line.slice(13)), { step: 'search', source: 'Some indexer', ms: 3, ok: true, t: step.t, releases: [{ sure: true }], page: 2, reason: 'timeout' });
  withDetailed(true);
  assert.equal(cleanLog(`[KAIJU-STEP] ${JSON.stringify(step)}`), `[KAIJU-STEP] ${JSON.stringify(step)}`, 'on: byte for byte');
});

test('named() gives the name only with Field Notes on', () => {
  assert.equal(named('Some Film'), '<name>');
  withDetailed(true);
  assert.equal(named('Some Film'), 'Some Film');
});

test('an error nothing caught ends the app as before, said in a cleaned line with no more than its words', () => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    await import('./src/utils/appLogFirst.ts');
    const { keepOutOfLog } = await import('./src/utils/appLog.ts');
    keepOutOfLog(() => ({ secrets: ['kept-word-of-it'] }));
    console.error('asked:', Object.assign(new Error('refused kept-word-of-it'), { code: 'EREFUSED', config: { headers: { 'X-Api-Key': 'in-the-request' } } }));
    process.stdout.write('written past the console: kept-word-of-it\\n');
    console.log('set outside the app: from-the-environment, env-news-account');
    process.emitWarning('a warning with kept-word-of-it');
    setTimeout(() => { throw new Error('fell over on https://x.example/a?k=kept-word-of-it'); }, 50);
  `], { encoding: 'utf8', env: { ...process.env, SOME_API_KEY: 'from-the-environment', SOME_SERVICE_USER: 'env-news-account' } });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 1, out);
  assert.doesNotMatch(out, /kept-word-of-it|in-the-request/);
  for (const said of [/asked: Error: refused \*\*\*/, /code: EREFUSED/, /past the console: \*\*\*/, /set outside the app: \*\*\*, <name>/, /a warning with \*\*\*/, /fell over on https:\/\/x\.example/]) assert.match(out, said);
});

test('with Field Notes off, a title the app named is taken out wherever another program repeats it', () => {
  named('Quokka Returns');
  named('Some.Quokka.Film.2023.720p.WEB-DL.x264-GRP');
  for (const [line, want] of [
    ['the indexer answered error 900: Nothing here for Quokka Returns 2023', 'the indexer answered error 900: Nothing here for <name> 2023'],
    ['AltMount rejected the Source (400): "quokka returns is already here"', 'AltMount rejected the Source (400): "<name> is already here"'],
    ['AltMount could not process the Source: {"error":"could not import \\"Quokka Returns\\" (2023): a part of it is mis', 'AltMount could not process the Source: {…}'],
    ['a line about Quokka Returnsx', 'a line about Quokka Returnsx'],
  ]) assert.equal(cleanLog(line), want);
  withDetailed(true);
  assert.equal(cleanLog('Nothing here for Quokka Returns'), 'Nothing here for Quokka Returns');
});

test('a list with hundreds of new names is logged without holding the app up', () => {
  const started = performance.now();
  for (let i = 0; i < 600; i++) {
    const line = cleanLog(`   kept "${named(`Some.Long.Show.Name.S0${i % 9}E${i}.2160p.WEB-DL.DDP5.1.Atmos.H.265-GRP${i}`)}" [Some indexer] 12.3 GB`);
    assert.equal(line, '   kept "<name>" [Some indexer] 12.3 GB');
  }
  const ms = performance.now() - started;
  assert.ok(ms < 1500, `600 names took ${Math.round(ms)} ms`);
});

test('the names last written are the ones still taken out, and the longest one that fits', () => {
  named('Wombat Harbour');
  for (let i = 0; i < 200; i++) named(`Filler title number ${i}`);
  named('Wombat Harbour');
  for (let i = 200; i < 400; i++) named(`Filler title number ${i}`);
  named('Wombat Harbour Nights');
  assert.equal(cleanLog('refused: Wombat Harbour Nights, WOMBAT HARBOUR'), 'refused: <name>, <name>');
});

test('what describes a title is written with Field Notes on only, and is not taken for a name', () => {
  const line = () => cleanLog(`Resolved "${named('Quokka Returns')}"${aboutTitle(' (2023, Japan) [Drama] [104min]')}`);
  assert.equal(line(), 'Resolved "<name>"');
  assert.equal(cleanLog('started on 2023-11-04'), 'started on 2023-11-04');
  withDetailed(true);
  assert.equal(line(), 'Resolved "Quokka Returns" (2023, Japan) [Drama] [104min]');
});

// --- A very long line ---

/** A program's answer can be one line this long. Read again from each of its characters, it held the whole app up. */
const LONG_LINE = 40_000;
/** Of the processor's own time, so a busy machine fails nothing. */
const LIMIT_MS = 400;
const long = (piece: string, length = LONG_LINE) => piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
const HOSTILE_LINES: [what: string, line: string][] = [
  ['one word', long('a')],
  ['ordinary words', long('the list was asked for again and nothing came back ')],
  ['words with dots between', long('a.')],
  ['slashes', long('/')],
  ['paths', long(' /a')],
  ['addresses cut off', long('http:/ ')],
  ['addresses', long('http://a.example/b?c=d ')],
  ['quotes', long('"')],
  ['quotes before the end of a JSON error', `${long('" ')} is not valid JSON`],
  ['spaces', `a${long(' ')}b`],
  ['video names', long('a film.mkv ')],
  ['video endings', long('.mkv')],
  ['video endings run on into a word', long('.mkva')],
  ['the mark of a step line', long('[KAIJU-STEP] {', 3 * LONG_LINE)],
  ['the mark of a step line, its end in place', `${long('[KAIJU-STEP] {', 3 * LONG_LINE)}\u2028}`],
  ['keys named with no value', long('password ')],
  ['login words', long('Basic ')],
  ['unclosed double braces', long('{{')],
  ['repeated braced passwords', long('{{pw}} ')],
];

for (const on of [false, true]) {
  for (const [what, line] of HOSTILE_LINES) {
    test(`a very long line is cleaned at once: ${what} (Field Notes ${on ? 'on' : 'off'})`, () => {
      withDetailed(on);
      const start = process.cpuUsage();
      cleanLog(line);
      const ms = process.cpuUsage(start).user / 1000;
      assert.ok(ms < LIMIT_MS, `it took ${Math.round(ms)} ms, over ${LIMIT_MS}`);
    });
  }

  test(`a line is cleaned to its end, however long it is (Field Notes ${on ? 'on' : 'off'})`, () => {
    withDetailed(on);
    assert.equal(cleanLog(''), '');
    const end = ' password=unsaved1 https://indexer.example/a?key=unsaved2 "/media/Some Film.mkv"';
    const cleaned = ` password=*** https://indexer.example${on ? '/a?***' : ''} "${on ? '/media/Some Film.mkv' : '/<name>'}"`;
    for (const length of [0, LONG_LINE - 1, LONG_LINE, LONG_LINE + 1]) {
      const before = long('so it went on, ', length - Math.min(length, end.length));
      assert.equal(cleanLog(before + end), before + cleaned, `${length} characters`);
    }
  });
}

test('names, paths, addresses and JSON errors are taken out of an ordinary line', () => {
  const lines: [line: string, short: string, withFieldNotes: string][] = [
    ['opened Some Film 2026.mkv and Other.mp4 now', '<name> now', 'opened Some Film 2026.mkv and Other.mp4 now'],
    ['opened: Some Film.mkv, then "Other Film.mkv" (x.avi)', 'opened: <name>, then "<name>" (<name>)', 'opened: Some Film.mkv, then "Other Film.mkv" (x.avi)'],
    ['a Film.mkvx and .mkv', '<name>', 'a Film.mkvx and .mkv'],
    ['.mkv alone', '.mkv alone', '.mkv alone'],
    ['in /media/Some Film/Film.mkv now', 'in /<name> now', 'in /media/Some Film/Film.mkv now'],
    ['in a/b/Film.mkv and /c/Film.mkv', 'in a/b/<name> and /<name>', 'in a/b/Film.mkv and /c/Film.mkv'],
    ['_http://host.example/a?b c', '_http://host.example/a?*** c', '_http://host.example/a?*** c'],
    ['1http://host.example/a?b c', '1http://host.example/a?*** c', '1http://host.example/a?*** c'],
    ['-x+http://u:p@host.example/a?b c', '-x+http://host.example c', '-x+http://host.example/a?*** c'],
    ['://host.example/a http://u@b.example/c', '://host.example/a http://b.example', '://host.example/a http://b.example/c'],
    ['a?/b?c d?e /f? /g?h', 'a?/b?*** d?e /f? /g?***', 'a?/b?*** d?e /f? /g?***'],
    ['it said ..."a "b" c"... is not valid JSON', 'it said what was sent is not valid JSON', 'it said what was sent is not valid JSON'],
    ['x "a" is not valid JSON, "b" is not valid JSON "c"', 'x what was sent is not valid JSON "c"', 'x what was sent is not valid JSON "c"'],
    ['one " is not valid JSON', 'one " is not valid JSON', 'one " is not valid JSON'],
  ];
  for (const [line, short, withFieldNotes] of lines) {
    withDetailed(false);
    assert.equal(cleanLog(line), short, line);
    withDetailed(true);
    assert.equal(cleanLog(line), withFieldNotes, line);
  }
});
