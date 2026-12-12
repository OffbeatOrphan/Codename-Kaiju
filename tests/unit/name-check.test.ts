// The name check: an odd name, a Source an ID search found whose name fits none of the title's names, is
// looked up by its name on TMDB and TVDB (Cinemeta when no key is set). One that is exactly another title's name is
// dropped; one the lookup gives for the title asked for is sure; one that stays unsure plays last, with a mark. A
// matching size alone no longer makes an odd name sure. The release names and sizes are real ones.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listRuleForTitle } from '../../src/addon/listRule.ts';
import { sureFirst, videoProof, type FlowTitle } from '../../src/parsers/searchFlow.ts';
import { buildStreams } from '../../src/addon/streamBuilder.ts';
import type { NameLookup, NameQuery, NameAnswer } from '../../src/lookups/nameLookup.ts';
import { captureLogs } from './capture-logs.ts';
import { configData } from '../../src/config/index.ts';

/** A Release as Kaiju Search hands it to the list: one indexer's Source, the ways that found it. */
function found(title: string, size: number, foundBy: string[], indexerName = 'DrunkenSlug') {
  return { title, size, link: `https://indexer.test/getnzb/${encodeURIComponent(title)}-${size}`, indexerName, foundBy };
}

/** The list's rule for a title as its title lookup knows it, for a viewer's play of it; `names` stands in for the
 *  name lookup (TMDB and TVDB). */
function ruleOf(imdbId: string, flow: FlowTitle, names?: NameLookup) {
  return listRuleForTitle({ manifestKey: 'unit-test', type: flow.type, imdbId, season: flow.season, episode: flow.episode }, { flow }, { names }).rule;
}

/** A stand-in name lookup: its answer for each name, as the services would give it; every name it was asked. */
function standIn(answers: Record<string, NameAnswer>): NameLookup & { asked: NameQuery[] } {
  const asked: NameQuery[] = [];
  return { asked, lookUp: async q => { asked.push(q); return answers[q.name] ?? { verdict: 'unsure' }; } };
}

const casualty: FlowTitle = { type: 'series', name: 'Casualty', season: 1, episode: 2 };

const pansLabyrinth: FlowTitle = { type: 'movie', name: "Pan's Labyrinth", year: '2006' };

test("an odd name the size of a sure Source is not made sure by its size alone (Hellboy under Pan's Labyrinth)", async () => {
  const rule = ruleOf('tt0457430', pansLabyrinth);
  const list = [
    found('Pans.Labyrinth.2006.2160p.HDR.UHD.BluRay.DTS-HD.MA.5.1.x265-10bit-HDS', 15516165473, ['id:imdb', 'name:main']),
    found('Hellboy I (2004) 1080p', 15516871914, ['id:imdb'], 'NinjaCentral'),
  ];
  let kept: any[] = [];
  await captureLogs(async () => { kept = rule.keeps(list); });
  const hellboy = kept.find(r => r.title.startsWith('Hellboy'));
  assert.ok(hellboy, 'the list keeps it (the lookup has not said it is another title)');
  assert.equal(hellboy.flow, 'maybe');
  assert.equal(hellboy.proof, undefined);
});

test('Casualty S01E02 with only Casualty 1900s, another show the lookup knows, keeps nothing, and the list says why', async () => {
  const names = standIn({ 'Casualty 1900s': { verdict: 'another', other: 'Casualty 1900s', service: 'TVDB' } });
  const rule = ruleOf('tt0096555', casualty, names);
  const list = [found('Casualty.1900s.S01E02.WEBRip.x264-ION10', 668514675, ['id:imdb', 'id:tmdb', 'id:tvdb', 'id:tvmaze'])];
  let kept: any[] = [];
  const logs = await captureLogs(async () => { await rule.lookUp(list); kept = rule.keeps(list, { logged: true }); });
  assert.deepEqual(kept, []);
  assert.deepEqual(names.asked.map(q => [q.name, q.kind]), [['Casualty 1900s', 'series']]);
  assert.match(logs, /Casualty\.1900s\.S01E02\.WEBRip\.x264-ION10.*its name is another title's, "Casualty 1900s" \(TVDB\)/);
});

const exorcist: FlowTitle = { type: 'movie', name: 'The Exorcist', year: '1973' };

test('an odd name the lookup also gives for the title asked for is kept, and sure', async () => {
  const names = standIn({ 'Der Exorzist': { verdict: 'asked', name: 'Der Exorzist', service: 'TMDB' } });
  const rule = ruleOf('tt0070047', exorcist, names);
  const list = [found('Der.Exorzist.1973.German.1080p.BluRay.AC3.x264-OYHD', 15730469804, ['id:imdb'])];
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp(list); kept = rule.keeps(list); });
  assert.deepEqual(names.asked.map(q => [q.name, q.kind, q.year]), [['Der Exorzist', 'movie', 1973]]);
  assert.deepEqual(kept.map(r => [r.title, r.flow, r.proof]), [['Der.Exorzist.1973.German.1080p.BluRay.AC3.x264-OYHD', 'sure', 'name lookup']]);
  assert.match(kept[0].flowWhy, /^TMDB gives its name, "Der Exorzist", for the title; by its name alone: /);
});

test('an odd name with no lookup answer within the cap plays last, after the maybes, and its list entry carries the mark', async () => {
  const names: NameLookup = { lookUp: () => new Promise<NameAnswer>(() => {}) }; // a service that never answers
  const { rule, play } = listRuleForTitle({ manifestKey: 'unit-test', type: 'movie', imdbId: 'tt0457430' }, { flow: pansLabyrinth }, { names });
  const list = [
    found('Hellboy I (2004) 1080p', 15516871914, ['id:imdb'], 'NinjaCentral'),
    found('Pans Labyrinth 720p HDTV x264 (2006) NL Subs', 1468006400, ['name:main']),
    found('Pans.Labyrinth.2006.2160p.HDR.UHD.BluRay.DTS-HD.MA.5.1.x265-10bit-HDS', 15516165473, ['id:imdb', 'name:main']),
  ];
  let kept: any[] = [];
  const started = Date.now();
  await captureLogs(async () => { await rule.lookUp(list, 50); kept = rule.keeps(list); });
  assert.ok(Date.now() - started < 1000, 'the list waits no longer than the cap');
  const hunted = sureFirst(rule.candidates(list)).map(c => [c.title, c.flow]);
  assert.deepEqual(hunted, [
    ['Pans.Labyrinth.2006.2160p.HDR.UHD.BluRay.DTS-HD.MA.5.1.x265-10bit-HDS', 'sure'],
    ['Pans Labyrinth 720p HDTV x264 (2006) NL Subs', 'maybe'],
    ['Hellboy I (2004) 1080p', 'maybe'],
  ]);
  // The mark is the top line of the entry's text, a line of its own, in every entry style; no other entry has it.
  const MARK = 'CAUTION: Possible Imposter Title';
  const savedStyle = configData.entryStyle;
  try {
    for (const style of ['detailed', 'compact', 'releaseName'] as const) {
      configData.entryStyle = style;
      const { streams } = buildStreams({ allResults: kept, play, now: Date.now() });
      const marked = streams.filter(s => s.title!.split('\n')[0] === MARK);
      assert.equal(marked.length, 1, `${style}: one entry marked: ${streams.map(s => s.title).join('\n---\n')}`);
      const release = JSON.parse(Buffer.from(new URL(marked[0].url!).searchParams.get('t')!, 'base64url').toString()).title;
      assert.equal(release, 'Hellboy I (2004) 1080p', `${style}: the marked entry is Hellboy's`);
      assert.ok(marked[0].title!.split('\n').length > 1, `${style}: the mark is a line of its own, above the entry's own lines`);
      assert.equal(streams.filter(s => s.title!.includes(MARK)).length, 1, `${style}: no other entry carries it`);
    }
  } finally {
    configData.entryStyle = savedStyle;
  }
});

test("when the title's own name is not known, nothing is looked up and nothing is dropped (Babe)", async () => {
  // As seen with Babe: the title lookup came late, so every ID find fit no name.
  const names = standIn({ Babe: { verdict: 'another', other: 'Babe', service: 'TMDB' } });
  const rule = ruleOf('tt0112431', { type: 'movie', name: '', year: '1995' }, names);
  const list = [
    found('Babe.1995.2160p.UHD.Remux.HEVC.HDR.DV.DTS-HD.MA.5.1.DUAL-Rick.SD-BiOMA', 69893752894, ['id:imdb'], 'NinjaCentral'),
    found('Babe 1995 1080p BluRay DoVi HDR10 DTS-HD MA 5 1 x265-GeneMige', 8257738004, ['id:imdb'], 'NinjaCentral'),
  ];
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp(list); kept = rule.keeps(list); });
  assert.deepEqual(names.asked, []);
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map(r => r.nameCheck), [undefined, undefined], 'no mark either');
});

test('with odd names looked up at play, the list asks nothing and keeps Casualty 1900s, unsure and marked', async () => {
  const saved = configData.play;
  configData.play = { ...saved, oddNamesLookedUp: 'at-play' };
  try {
    const names = standIn({ 'Casualty 1900s': { verdict: 'another', other: 'Casualty 1900s', service: 'TVDB' } });
    const rule = ruleOf('tt0096555', casualty, names);
    const list = [found('Casualty.1900s.S01E02.WEBRip.x264-ION10', 668514675, ['id:imdb', 'id:tmdb', 'id:tvdb', 'id:tvmaze'])];
    let kept: any[] = [];
    await captureLogs(async () => { await rule.lookUp(list); kept = rule.keeps(list); });
    assert.deepEqual(names.asked, [], 'the list does not wait for the lookup');
    assert.deepEqual(kept.map(r => [r.title, r.flow, r.nameCheck]), [['Casualty.1900s.S01E02.WEBRip.x264-ION10', 'maybe', 'unsure']]);
  } finally {
    configData.play = saved;
  }
});

test("a show's odd name with no SxxEyy is looked up by the name before its season or date: Casualty 1900s' pack leaves the list", async () => {
  const names = standIn({ 'Casualty 1900s': { verdict: 'another', other: 'Casualty 1900s', service: 'TVDB' } });
  const rule = ruleOf('tt0096555', casualty, names);
  const list = [
    found('Casualty.1900s.S01.1080p.WEB.H264-ION10', 4831838208, ['id:imdb']),
    found('Casualty 1900s Season 1 720p WEBRip', 2684354560, ['id:imdb']),
    found('Casualty.1900s.2008.03.02.WEBRip.x264-ION10', 668514675, ['id:imdb']),
  ];
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp(list); kept = rule.keeps(list); });
  assert.deepEqual([...new Set(names.asked.map(q => q.name))], ['Casualty 1900s']);
  assert.deepEqual(kept.map(r => r.title), []);
});

test("an odd name whose NZB holds a video file that fits the title is sure from then on, its odd mark gone; another title's file proves nothing", async () => {
  const rule = ruleOf('tt0096555', casualty, standIn({}));
  const list = [found('Casualty.1900s.S01E02.WEBRip.x264-ION10', 668514675, ['id:imdb'])];
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp(list); kept = rule.keeps(list); });
  assert.equal(kept[0].nameCheck, 'unsure');
  const proved = videoProof(kept[0], 'Casualty.S01E02.Hit.and.Run.1080p.mkv', casualty);
  assert.deepEqual(proved && [proved.flow, proved.proof, proved.nameCheck], ['sure', 'nzb video', undefined]);
  assert.equal(videoProof(kept[0], 'Casualty.1900s.S01E02.WEBRip.x264-ION10.mkv', casualty), undefined, "another title's file name proves nothing");
});
