// The archive fixtures (tests/fixtures/archives/make.sh) that stand for real releases, as the unit tests and the
// parity scenarios post them. Here, not beside the fixtures: the integration runner copies only this folder.

/** iVy's Star Wars Clone Wars S01 RAR5 set, in part order: one file inside, named S01E01-E10. */
export const IVY_PARTS = [1, 2, 3, 4, 5, 6].map(i => `star-wars-ivy.part${i}.rar`);
