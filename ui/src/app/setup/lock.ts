// Why "Poke the Beast and install" is still locked, in words: the first required part of Connect
// that has not passed, in Connect's order. Null once Install is unlocked.
import type { SetupState } from './useSetupState';

const FIRST: Record<string, string> = {
  login: 'Create your login first',
  provider: 'Add your Usenet provider first',
  tmdb: 'Add the TMDB key first',
  indexer: 'Add an indexer first',
};

export function lockReason(state: SetupState): string | null {
  if (state.installUnlocked) return null;
  if (!state.passed.login) return FIRST.login;
  return FIRST[state.needed[0]] ?? 'Finish Connect first';
}
