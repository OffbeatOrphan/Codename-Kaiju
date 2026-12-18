// The contents (`t`) of a list entry's link, for a suite that plays a Source without asking a list. The Source gets its
// reference from Codename: Kaiju itself, as the list's entries do; a server in a process of its own knows it once it
// starts again.
const { linkRefsOf } = await import(process.env.A4_APP_ROOT + '/dist/play/streamLinks.js');

/** `rest`: the link's other fields ({ ty, season, episode, ... }). */
export function linkContents({ nzbUrl, title, indexerName }, rest = {}) {
  const [ref] = linkRefsOf([{ nzbUrl, title, indexerName }]);
  return Buffer.from(JSON.stringify({ ref, title, ...rest })).toString('base64url');
}
