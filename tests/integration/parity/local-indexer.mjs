// The suites that put the app's modules together themselves serve their NZBs from loopback. The app fetches an NZB link
// there only for an indexer saved as one the owner added at a local address (src/indexers/indexerPlace.ts), so such a
// suite saves its made-up indexer here, switched off: no search asks it.

/** Saves `name` in the app's settings as an indexer added at a local address. */
export function saveLocalIndexer(configData, name = 'Parity') {
  configData.indexers = [...(configData.indexers ?? []).filter((i) => i.name !== name),
    { name, url: 'http://127.0.0.1/api', apiKey: 'synthetic', enabled: false, local: true }];
}
