/**
 * The paths a Player asks for under an install link, written once: the routes that answer them use these, and so does
 * `mountPlayerLinks`, which lets any website read their answers.
 */
/** The add-on's manifest. */
export const MANIFEST_PATH = '/manifest.json';
/** A title's stream list; a request may carry extra properties (`/stream/movie/tt1/quality=4k.json`). */
export const STREAM_LIST_PATH = '/stream/:type/:id/:extra?.json';
/** A play, under `/play`: the stream entry (its file name is only for the player to show) and the video. */
export const PLAY_PATHS = { stream: '/stream/:filename?', video: '/v' } as const;
/** The file name in the play link of the entry that says every copy found is one the Biome's answers never play. */
export const NEVER_PLAYS_PATH = 'never-plays';
