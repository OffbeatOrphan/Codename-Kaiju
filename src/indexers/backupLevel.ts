/**
 * An indexer's place among the backups: 0 for a main one, asked first; 1, 2, 3 and so on for Backup 1, 2, 3, each asked
 * only for what those before it do not have. The settings keep `backup` and, from Backup 2 on, `backupLevel`.
 */
import type { UsenetIndexer } from '../types.js';

/** The file can be written by hand: a level that is none counts as Backup 1, and one without `backup` as main. */
export function backupPlace({ backup, backupLevel }: Pick<UsenetIndexer, 'backup' | 'backupLevel'>): number {
  if (backup !== true) return 0;
  return Number.isSafeInteger(backupLevel) && backupLevel! >= 2 ? backupLevel! : 1;
}
