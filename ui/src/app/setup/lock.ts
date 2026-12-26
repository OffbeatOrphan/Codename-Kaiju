// Why "Poke the Beast and install" and the Install page are still locked, in words, and the step to go to: the first
// required part that has not passed, in setup's order. Null once they are open.
import type { SetupPart, SetupState } from './useSetupState';

export interface Lock {
  reason: string;
  /** What is missing, in short, beside "Locked". */
  note: string;
  to: string;
  toLabel: string;
}

const connect = (reason: string): Lock => ({ reason, note: 'Needs Connect', to: '/setup/connect', toLabel: 'Go to Connect' });
export const NO_LOGIN: Lock = { reason: 'Create your login first', note: 'Needs a login', to: '/setup/login', toLabel: 'Go to Create login' };
const FIRST: Partial<Record<SetupPart, Lock>> = {
  provider: connect('Add your Usenet provider first'),
  tmdb: connect('Add the TMDB key first'),
  indexer: connect('Add an indexer first'),
  biome: { reason: 'Set up your Biome first', note: 'Needs your Biome', to: '/setup/biome', toLabel: 'Go to Set up your Biome' },
};

export function lockOf(state: SetupState): Lock | null {
  if (state.installUnlocked) return null;
  if (!state.passed.login) return NO_LOGIN;
  return FIRST[state.needed[0]] ?? connect('Finish Connect first');
}

/** The parts Connect still needs. */
export const connectNeeds = (state: SetupState) => state.needed.filter((part) => part !== 'biome');
