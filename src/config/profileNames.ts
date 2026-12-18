/**
 * A Device profile's name: at most PROFILE_NAME_MAX characters, typed or given. The names Add gives a new profile are 25
 * hand-picked kaiju names, checked once against the monsters and characters there are. One is picked at random among
 * those no profile of the user has (case doesn't matter). When all 25 are taken, a monster-film sequel of one is given
 * ("Return of Shimagon", "Child of Soramos"): never a number. When all 100 sequels are taken too, the user types a name.
 */

/** The longest name a profile may have. */
export const PROFILE_NAME_MAX = 40;

export const KAIJU_NAMES: readonly string[] = [
  'Shimagon', 'Funagon', 'Kirigon', 'Buchira', 'Hoshira', 'Inkora', 'Kemora', 'Yamirax', 'Kurerax', 'Sunarax', 'Terulon',
  'Nemulon', 'Utalon', 'Sawagar', 'Numagar', 'Tokagar', 'Akadax', 'Hebidax', 'Mizudax', 'Gorotor', 'Mushitor', 'Hanetor',
  'Kazemos', 'Otomos', 'Soramos',
];

/** The sequel titles a taken name comes back under, in order. */
const SEQUELS = ['Return of', 'Revenge of', 'Rise of', 'Child of'];

/** A kaiju name none of `used` has, ignoring case: from the list while one is free, else a sequel of one, else refused
 *  in words. `random` is Math.random's stand-in. */
export function pickKaijuName(used: readonly string[], random: () => number = Math.random): string {
  const taken = new Set(used.map(n => n.toLowerCase()));
  for (const names of [KAIJU_NAMES, SEQUELS.flatMap(s => KAIJU_NAMES.map(n => `${s} ${n}`))]) {
    const free = names.filter(n => !taken.has(n.toLowerCase()));
    if (free.length > 0) return free[Math.min(free.length - 1, Math.floor(random() * free.length))];
  }
  throw new Error('Every kaiju name is in use: type a name for the profile.');
}
