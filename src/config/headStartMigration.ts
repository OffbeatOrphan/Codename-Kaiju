// One-time move of an old config onto the Head start, kept apart from migrations.ts
// so it can be tested without loading a config from disk.

/**
 * A config may hold `whenToResolve` 'on-tile-selection' (the Play entry begins on a press), which
 * gets no Head start. Once, it moves to 'on-results', the default; the
 * marker `headStartMigrated` keeps a later choice of 'on-tile-selection'. True when anything changed.
 */
export function migrateToHeadStart(c: Record<string, unknown>): boolean {
  if (c.headStartMigrated === true) return false;
  const ur = c.play as Record<string, unknown> | undefined;
  if (ur && typeof ur === 'object' && ur.whenToResolve === 'on-tile-selection') ur.whenToResolve = 'on-results';
  c.headStartMigrated = true;
  return true;
}
