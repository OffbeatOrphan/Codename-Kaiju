// The stand-ins of the play-time world: a scenario's own are in the settings only while it runs.
const STAND_INS = ['Parity', 'Second', 'Refusing', 'Limited'];

// An indexer that refused rests for minutes (src/indexers/cooldown.ts), which a scenario's stand-in that answers again
// can't wait for: this ends every rest, as if its time were over. `load` imports a module of the app by its path.
export async function noneRests(load) {
  const { configData } = await load('config/index');
  const { forgetIndexerState } = await load('indexers/state');
  for (const name of [...STAND_INS, ...configData.indexers.map(i => i.name)]) forgetIndexerState(name);
}
