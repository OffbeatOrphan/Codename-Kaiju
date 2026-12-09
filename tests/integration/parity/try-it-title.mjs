// Try it's title in the play-time world: its Sources offered on the fake indexer, and Try it asked through
// setup's route. Shared by try-it.mjs and try-it-slow.mjs.

/** Try it's title. */
export const MARIO = { imdbId: 'tt6718170', name: 'The Super Mario Bros. Movie', year: '2023' };
const GB = 1024 ** 3;

/** A reason as Try it ends a sentence with it: a full stop added unless it has one. */
export const sentence = s => (/[.!?]$/.test(s) ? s : `${s}.`);
let scenarioNo = 0;

/**
 * Offer Try it's title on the fake indexer, in list order (same quality, sizes going down from `top` GB, so Codename: Kaiju's
 * sort keeps it, each too small to be the Gemini of the one above). Each spec: { kind: 'healthy' | 'dead' (articles missing: fails its Health check) | 'rejected' (passes
 * its check, AltMount fails its import) | 'refused' (on an indexer that refuses every grab: its own link), maybe?: a
 * maybe of Search Flow (`-CE` between the name and the year), title?: its release name, for a second upload of one }. Tags are the scenario's own, so no scenario meets
 * another's dead or ready marks.
 */
export function offerMario({ backend, indexer }, specs, { top = 40 } = {}) {
  const n = ++scenarioNo;
  const items = specs.map((spec, i) => {
    const tag = `try${n}s${i + 1}`;
    const title = spec.title ?? `The.Super.Mario.Bros.Movie${spec.maybe ? '-CE' : ''}.2023.2160p.WEB-DL.H265-TRY${n}S${i + 1}`;
    const media = Buffer.from(`Codename: Kaiju Try it bytes for ${tag}`);
    const link = spec.kind === 'dead' ? backend.addMovie(tag, title, media, { dead: true })
      : spec.kind === 'rejected' ? backend.addRejected(tag, title)
      : spec.kind === 'refused' ? indexer.nzbLink(tag)
      : backend.addMovie(tag, title, media);
    return { tag, title, media, link, size: Math.round(top * 0.7 ** i * GB) };
  });
  indexer.offer(MARIO.imdbId, items);
  return items;
}

/** The play-time world with Try it's title named by Cinemeta and `tryIt(method)`: setup's route asked (POST starts or
 *  joins a Try it, GET follows the one under way), answering { status, json }. */
export function tryItIn(w) {
  w.cinemeta.add(MARIO.imdbId, { name: MARIO.name, year: MARIO.year });
  w.tryIt = async (method = 'POST') => {
    const res = await fetch(`${w.kaiju}/api/setup/try`, { method });
    return { status: res.status, json: await res.json() };
  };
  return w;
}
