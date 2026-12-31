/**
 * Largest sizes the app reads from outside. Set from the sizes of real releases and real indexer answers
 * measured in the saved check folders, with room (the measured largest ones are far below both).
 * `limits` is an object so a test can lower them.
 */
export const limits = {
  /** One NZB. Measured largest NZB: about 32 MB (a film); a 476 GB release is estimated at 60-105 MB. */
  nzbBytes: 256 * 1024 * 1024,
  /** All NZBs kept on disk together (nzbContentCache). */
  nzbCacheBytes: 256 * 1024 * 1024,
  /** All NZB text held in memory: not on disk yet, or on a disk that takes none (nzbContentCache). */
  nzbHeldBytes: 128 * 1024 * 1024,
  /** All search answers kept in memory together (src/indexers/searchCache.ts). */
  searchCacheBytes: 128 * 1024 * 1024,
  /** One indexer answer (a search page, the capabilities). Measured largest: about 344 KB. */
  indexerAnswerBytes: 16 * 1024 * 1024,
};

/** A body went past its limit; reading stopped there. */
export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`the answer is larger than the ${limit}-byte limit`);
    this.name = 'BodyTooLargeError';
  }
}
